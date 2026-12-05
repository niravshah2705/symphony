package agentstream

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"time"
)

// waitingLines bounds the queue between the reader and parser. Beyond this limit,
// reading pauses and later lines receive their timestamp when reading resumes.
const waitingLines = 64

type stampedLine struct {
	line    []byte
	arrived time.Time
	err     error
}

// readStamped timestamps each line before queuing it for parsing.
// The bounded queue still applies backpressure when the consumer falls behind.
func readStamped(r io.Reader, max int, done <-chan struct{}, dialect string) <-chan stampedLine {
	lines := make(chan stampedLine, waitingLines)
	go func() {
		defer close(lines)
		reader := bufio.NewReaderSize(r, min(max+1, 64*1024))
		for {
			line, err := readBoundedLine(reader, max, dialect)
			select {
			case lines <- stampedLine{line: line, arrived: time.Now(), err: err}:
			case <-done:
				return
			}
			if err != nil {
				return
			}
		}
	}()
	return lines
}

// LineReader yields one transcript line at a time, and io.EOF once the writer is gone.
type LineReader func() ([]byte, error)

// NewLineReader reads a stream synchronously instead of through the goroutine readStamped runs
// for a one-shot parse. A driver that stops inside a stream — to answer the CLI, then keep
// reading — needs that: a prefetched reader keeps pulling bytes after the parse stops, so
// whatever it took off the pipe while nobody was listening is gone when the next stretch begins.
// One reader, held for the life of the process, is what makes the pause lossless.
func NewLineReader(r io.Reader, max int, dialect string) LineReader {
	buffered := bufio.NewReaderSize(r, min(max+1, 64*1024))
	return func() ([]byte, error) { return readBoundedLine(buffered, max, dialect) }
}

func readBoundedLine(r *bufio.Reader, max int, dialect string) ([]byte, error) {
	var line []byte
	for {
		fragment, err := r.ReadSlice('\n')
		if len(line)+len(fragment) > max {
			return nil, fmt.Errorf("%s event exceeds %d bytes", dialect, max)
		}
		line = append(line, fragment...)
		if err != bufio.ErrBufferFull {
			return line, err
		}
	}
}

// eachLine reads one JSON object per line and hands each non-empty line to decode with the moment
// it arrived, so a dialect whose events carry no timestamps can still time its spans. It returns
// the first decoding error, or the reader's failure when the reader is what stopped the loop.
func eachLine(r io.Reader, max int, dialect string, decode func([]byte, time.Time) error) error {
	done := make(chan struct{})
	defer close(done)
	for item := range readStamped(r, max, done, dialect) {
		if len(bytes.TrimSpace(item.line)) > 0 {
			if err := decode(item.line, item.arrived); err != nil {
				return err
			}
		}
		if item.err == io.EOF {
			return nil
		}
		if item.err != nil {
			return fmt.Errorf("read %s event: %w", dialect, item.err)
		}
	}
	return nil
}
