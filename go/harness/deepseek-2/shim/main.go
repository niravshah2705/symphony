// kagent 1.0.0 -> BYO bootstrap shim for the PR-era DSH adapter.
//
// 1.0.0 delivers config via a KAGENT_BOOTSTRAP_JSON descriptor + BootstrapService
// gRPC; the adapter (pinned to kagent 0a57368) expects the legacy inline
// KAGENT_CONFIG_JSON / KAGENT_AGENT_CARD_JSON env contract and strict ADK-proto
// parsing. This shim fetches the bundle, verifies its digest, then re-encodes the
// config through the PINNED ADKConfig type with DiscardUnknown so fields added
// after the pin (e.g. builtin_tools) drop instead of failing the strict parse.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/encoding"
	"google.golang.org/protobuf/encoding/protojson"

	configv1 "github.com/kagent-dev/kagent/go/api/gen/kagent/config/v1"
)

const (
	envDescriptor = "KAGENT_BOOTSTRAP_JSON"
	envLegacyCfg  = "KAGENT_CONFIG_JSON"
	envLegacyCard = "KAGENT_AGENT_CARD_JSON"
	maxBundle     = (256 << 10) + (1 << 10)
)

type descriptor struct {
	FormatVersion   uint32 `json:"format_version"`
	ControlPlaneURL string `json:"control_plane_url"`
	Revision        string `json:"revision"`
	SHA256          string `json:"sha256"`
}

type bundle struct {
	formatVersion uint32
	revision      string
	configJSON    []byte
	agentCardJSON []byte
	sha256        string
}

func (b *bundle) digest() string {
	h := sha256.New()
	_ = binary.Write(h, binary.BigEndian, b.formatVersion)
	for _, field := range [][]byte{[]byte(b.revision), b.configJSON, b.agentCardJSON} {
		_ = binary.Write(h, binary.BigEndian, uint64(len(field)))
		_, _ = h.Write(field)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// ---------------------------------------------------------------- gRPC raw codec

type rawBytes struct{ data []byte }

func (*rawBytes) Reset()         {}
func (*rawBytes) String() string { return "rawBytes" }
func (*rawBytes) ProtoMessage()  {}

type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error) { return v.(*rawBytes).data, nil }
func (rawCodec) Unmarshal(data []byte, v any) error {
	if len(data) > maxBundle {
		return fmt.Errorf("bundle exceeds size limit")
	}
	v.(*rawBytes).data = append([]byte(nil), data...)
	return nil
}
func (rawCodec) Name() string { return "proto" }

// ------------------------------------------------------------------- wire parse

type wireField struct {
	num  uint32
	typ  uint32
	uvar uint64
	data []byte
}

func parseWire(data []byte) ([]wireField, error) {
	var out []wireField
	r := bytes.NewReader(data)
	for r.Len() > 0 {
		key, err := binary.ReadUvarint(r)
		if err != nil {
			return nil, err
		}
		num, typ := uint32(key>>3), uint32(key&7)
		switch typ {
		case 0:
			v, err := binary.ReadUvarint(r)
			if err != nil {
				return nil, err
			}
			out = append(out, wireField{num: num, typ: typ, uvar: v})
		case 2:
			l, err := binary.ReadUvarint(r)
			if err != nil {
				return nil, err
			}
			if uint64(r.Len()) < l {
				return nil, fmt.Errorf("truncated length-delimited field")
			}
			b := make([]byte, int(l))
			if _, err := r.Read(b); err != nil {
				return nil, err
			}
			out = append(out, wireField{num: num, typ: typ, data: b})
		case 5:
			b := make([]byte, 4)
			if _, err := r.Read(b); err != nil {
				return nil, err
			}
			out = append(out, wireField{num: num, typ: typ, data: b})
		case 1:
			b := make([]byte, 8)
			if _, err := r.Read(b); err != nil {
				return nil, err
			}
			out = append(out, wireField{num: num, typ: typ, data: b})
		default:
			return nil, fmt.Errorf("unsupported wire type %d", typ)
		}
	}
	return out, nil
}

func parseBundle(data []byte) (*bundle, error) {
	var b bundle
	fields, err := parseWire(data)
	if err != nil {
		return nil, err
	}
	for _, f := range fields {
		if f.num != 1 || f.typ != 2 {
			continue // BootstrapServiceGetBootstrapConfigResponse.bundle
		}
		inner, err := parseWire(f.data)
		if err != nil {
			return nil, err
		}
		for _, g := range inner {
			switch g.num {
			case 1:
				b.formatVersion = uint32(g.uvar)
			case 2:
				b.revision = string(g.data)
			case 3:
				b.configJSON = g.data
			case 4:
				b.agentCardJSON = g.data
			case 5:
				b.sha256 = string(g.data)
			}
		}
	}
	return &b, nil
}

func isDigest(s string) bool {
	raw, err := hex.DecodeString(s)
	return err == nil && len(raw) == sha256.Size && hex.EncodeToString(raw) == s
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "shim: "+format+"\n", args...)
	os.Exit(1)
}

func main() {
	if os.Getenv(envLegacyCfg) != "" {
		fmt.Fprintln(os.Stderr, "shim: legacy config env present; exec unchanged")
		runChild()
	}
	raw := os.Getenv(envDescriptor)
	if raw == "" {
		fail("neither %s nor %s is set", envLegacyCfg, envDescriptor)
	}
	var d descriptor
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		fail("bad bootstrap descriptor: %v", err)
	}
	u, err := url.Parse(d.ControlPlaneURL)
	if err != nil || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		fail("invalid control-plane URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		fail("unsupported control-plane scheme")
	}
	if d.FormatVersion != 1 || !isDigest(d.Revision) || !isDigest(d.SHA256) {
		fail("invalid bootstrap descriptor fields")
	}

	const bundleDir = "/data/kagent/bootstrap"
	const bundlePath = bundleDir + "/bundle.pb"

	var replyData []byte
	fromCache := false
	if raw, err := os.ReadFile(bundlePath); err == nil {
		fmt.Fprintf(os.Stderr, "shim: using cached bundle %s (%d bytes)\n", bundlePath, len(raw))
		replyData = raw
		fromCache = true
	} else {
		port := u.Port()
		if port == "" {
			if u.Scheme == "https" {
				port = "443"
			} else {
				port = "80"
			}
		}
		encoding.RegisterCodec(rawCodec{})
		conn, err := grpc.NewClient(u.Hostname()+":"+port,
			grpc.WithTransportCredentials(insecure.NewCredentials()),
			grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(maxBundle)))
		if err != nil {
			fail("dial: %v", err)
		}
		defer conn.Close()

		reply := &rawBytes{}
		deadline := time.Now().Add(25 * time.Second)
		for {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				fail("bootstrap deadline exceeded")
			}
			ctx, cancel := context.WithTimeout(context.Background(), min(3*time.Second, remaining))
			callErr := conn.Invoke(ctx, "/kagent.runtime.v1.BootstrapService/GetBootstrapConfig", &rawBytes{data: []byte{}}, reply, grpc.PerRPCCredentials(bearer{}))
			cancel()
			if callErr == nil {
				break
			}
			fmt.Fprintf(os.Stderr, "shim: fetch retry: %v\n", callErr)
			time.Sleep(500 * time.Millisecond)
		}
		replyData = reply.data
	}

	b, err := parseBundle(replyData)
	if err != nil {
		n := len(replyData)
		if n > 160 {
			n = 160
		}
		fail("parse bundle: %v; B64:%s", err, base64.StdEncoding.EncodeToString(replyData))
	}
	if b.formatVersion != 1 || b.revision != d.Revision || b.sha256 != d.SHA256 || b.digest() != b.sha256 {
		fail("bootstrap bundle mismatch")
	}
	if len(b.configJSON)+len(b.agentCardJSON) > 256<<10 || !json.Valid(b.configJSON) || !json.Valid(b.agentCardJSON) {
		fail("invalid bootstrap payload")
	}
	if !fromCache {
		// Persist like the ADK loader so snapshot restores (whose egress policy
		// only mints kagent-runtime audience) never need a gRPC bootstrap fetch.
		if err := os.MkdirAll(bundleDir, 0o700); err != nil {
			fmt.Fprintf(os.Stderr, "shim: cache dir: %v\n", err)
		} else if tmp, err := os.CreateTemp(bundleDir, ".bundle-*"); err != nil {
			fmt.Fprintf(os.Stderr, "shim: cache temp: %v\n", err)
		} else {
			_, werr := tmp.Write(replyData)
			_ = werr
			if cerr := tmp.Close(); cerr == nil && werr == nil {
				if rerr := os.Rename(tmp.Name(), bundlePath); rerr != nil {
					fmt.Fprintf(os.Stderr, "shim: cache rename: %v\n", rerr)
				}
			}
			os.Remove(tmp.Name())
		}
	}

	var cfg configv1.ADKConfig
	if err := (protojson.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(b.configJSON, &cfg); err != nil {
		fail("decode config into pinned ADK proto: %v", err)
	}
	normalized, err := protojson.Marshal(&cfg)
	if err != nil {
		fail("re-encode config: %v", err)
	}
	if st, err := os.Stat("/data"); err == nil {
		fmt.Fprintf(os.Stderr, "shim: /data mode=%v", st.Mode())
		if sys, ok := st.Sys().(*syscall.Stat_t); ok {
			fmt.Fprintf(os.Stderr, " uid=%d gid=%d", sys.Uid, sys.Gid)
		}
		fmt.Fprintln(os.Stderr)
	}
	os.Setenv(envLegacyCfg, string(normalized))
	os.Setenv(envLegacyCard, string(b.agentCardJSON))
	fmt.Fprintf(os.Stderr, "shim: bootstrap ok; config %d bytes -> %d normalized\n", len(b.configJSON), len(normalized))
	runChild()
}

type bearer struct{}

func (bearer) GetRequestMetadata(context.Context, ...string) (map[string]string, error) {
	// The egress gateway replaces this placeholder with the actor JWT.
	return map[string]string{"authorization": "Bearer placeholder"}, nil
}
func (bearer) RequireTransportSecurity() bool { return false }

func runChild() {
	argv := os.Args[1:]
	if len(argv) == 0 {
		argv = []string{"/usr/local/bin/kagent-dsh-byo"}
	}
	if err := syscall.Exec(argv[0], argv, os.Environ()); err != nil {
		fail("exec: %v", err)
	}
}
