package main

import (
	"bytes"
	"encoding/base64"
	"os"
	"testing"
)

func TestParseDumpedBundle(t *testing.T) {
	raw, err := os.ReadFile("testdata/bundle-b64.txt")
	if err != nil {
		t.Skip("no dump")
	}
	data, err := base64.StdEncoding.DecodeString(string(bytes.TrimSpace(raw)))
	if err != nil {
		t.Fatal(err)
	}
	b, err := parseBundle(data)
	if err != nil {
		t.Fatalf("parseBundle: %v", err)
	}
	if b.formatVersion != 1 || len(b.configJSON) == 0 || len(b.agentCardJSON) == 0 || b.sha256 == "" {
		t.Fatalf("bad bundle %+v", b)
	}
	if b.digest() != b.sha256 {
		t.Errorf("digest mismatch: %s vs %s", b.digest(), b.sha256)
	}
}
