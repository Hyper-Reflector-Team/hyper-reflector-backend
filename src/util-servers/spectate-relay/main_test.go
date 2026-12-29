package main

import (
	"bufio"
	"encoding/base64"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type testClient struct {
	conn   net.Conn
	reader *bufio.Reader
}

func startRelay(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go handleTCPConn(conn)
		}
	}()
	return listener.Addr().String()
}

func dial(t *testing.T, addr string, role string, matchId string) *testClient {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	client := &testClient{conn: conn, reader: bufio.NewReader(conn)}
	client.write(t, tcpHeader{Role: role, MatchID: matchId}, nil)
	return client
}

func (c *testClient) write(t *testing.T, header tcpHeader, payload []byte) {
	t.Helper()
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := writeFramed(c.conn, header, payload); err != nil {
		t.Fatalf("write %q: %v", header.Cmd, err)
	}
}

func (c *testClient) read(t *testing.T, wantCmd string) tcpHeader {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	header, err := readFramedHeader(c.reader)
	if err != nil {
		t.Fatalf("waiting for %q: %v", wantCmd, err)
	}
	if header.Cmd != wantCmd {
		t.Fatalf("got %q, want %q", header.Cmd, wantCmd)
	}
	if _, err := io.CopyN(io.Discard, c.reader, int64(header.PayloadSize)); err != nil {
		t.Fatal(err)
	}
	return header
}

func startPublisher(t *testing.T, addr string, matchId string) *testClient {
	t.Helper()
	tcpMu.Lock()
	previous := matchPublisherTCP[matchId]
	tcpMu.Unlock()
	publisher := dial(t, addr, "publisher", matchId)
	waitFor(t, "publisher registration", func() bool {
		tcpMu.Lock()
		defer tcpMu.Unlock()
		return matchPublisherTCP[matchId] != previous
	})
	return publisher
}

func joinAsSpectator(t *testing.T, addr string, matchId string, publisher *testClient) *testClient {
	t.Helper()
	spectator := dial(t, addr, "spectator", matchId)
	request := publisher.read(t, "snapshot-request")
	publisher.write(t, tcpHeader{Cmd: "snapshot-response", RequestID: request.RequestID, PayloadSize: 5}, []byte("state"))
	spectator.read(t, "snapshot-response")
	return spectator
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if done() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func watcherCount(matchId string) int {
	tcpMu.Lock()
	defer tcpMu.Unlock()
	return len(matchWatchersTCP[matchId])
}

func TestStalledSpectatorDoesNotFreezeOthers(t *testing.T) {
	addr := startRelay(t)
	publisher := startPublisher(t, addr, "stall")
	healthy := joinAsSpectator(t, addr, "stall", publisher)
	joinAsSpectator(t, addr, "stall", publisher)

	const frames = 20000
	var received atomic.Int64
	readErr := make(chan string, 1)
	go func() {
		for want := int64(1); want <= frames; want++ {
			_ = healthy.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
			header, err := readFramedHeader(healthy.reader)
			if err != nil || header.Frame != want {
				readErr <- "healthy spectator lost the feed"
				return
			}
			received.Store(want)
		}
		readErr <- ""
	}()

	data := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 2000)))
	for frame := int64(1); frame <= frames; frame++ {
		if frame%1000 == 0 {
			waitFor(t, "the healthy spectator to keep up", func() bool { return received.Load() >= frame-1000 })
		}
		publisher.write(t, tcpHeader{Cmd: "frame", Frame: frame, Data: data}, nil)
	}
	if problem := <-readErr; problem != "" {
		t.Fatal(problem)
	}
	waitFor(t, "the stalled spectator to be dropped", func() bool { return watcherCount("stall") == 1 })
}

func TestOldPublisherDisconnectKeepsNewSession(t *testing.T) {
	addr := startRelay(t)
	first := startPublisher(t, addr, "replace")
	second := startPublisher(t, addr, "replace")
	spectator := joinAsSpectator(t, addr, "replace", second)

	first.conn.Close()
	time.Sleep(200 * time.Millisecond)

	second.write(t, tcpHeader{Cmd: "frame", Frame: 1, Data: "eA=="}, nil)
	spectator.read(t, "frame")
	joinAsSpectator(t, addr, "replace", second)
}

func TestSpectatorsAreToldWhenThePublisherLeaves(t *testing.T) {
	addr := startRelay(t)
	publisher := startPublisher(t, addr, "leave")
	spectator := joinAsSpectator(t, addr, "leave", publisher)
	publisher.write(t, tcpHeader{Cmd: "frame", Frame: 1, Data: "eA=="}, nil)
	publisher.conn.Close()

	spectator.read(t, "frame")
	spectator.read(t, "publisher-disconnected")
	if _, err := spectator.reader.ReadByte(); err != io.EOF {
		t.Fatalf("got %v, want the connection closed", err)
	}
}

func TestSpectatorWithoutAPublisherGetsAnError(t *testing.T) {
	spectator := dial(t, startRelay(t), "spectator", "nobody")
	if header := spectator.read(t, "error"); header.Reason != "no publisher for match" {
		t.Fatalf("got %q", header.Reason)
	}
}
