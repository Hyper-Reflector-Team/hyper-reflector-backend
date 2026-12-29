package main

import (
	"encoding/json"
	"errors"
	"log"
	"net"
	"sync"
	"time"

	"hyper-reflector-util-servers/matchticket"
)

const (
	HOLE_PUNCH_SERVER_PORT = 33334

	// Players repeat their request every second until they get an answer, for 15 seconds at most.
	matchTimeout    = 60 * time.Second
	cleanupInterval = 30 * time.Second
	maxSendAttempts = 3
)

type Message struct {
	Ticket string `json:"ticket"`
	Kill   bool   `json:"kill"`
}

type Peer struct {
	UID     string `json:"uid"`
	Address string `json:"address"`
	Port    int    `json:"port"`
}

type MatchPayload struct {
	Peer    Peer   `json:"peer"`
	MatchID string `json:"matchId"`
}

type ControlPayload struct {
	Kill        bool   `json:"kill"`
	OpponentUID string `json:"opponentUid"`
	Reason      string `json:"reason"`
	MatchID     string `json:"matchId"`
}

type outgoing struct {
	to      *net.UDPAddr
	payload any
}

type match struct {
	addrs    [2]*net.UDPAddr // by player slot, nil until that player has been heard from
	paired   bool
	closed   bool
	lastSeen time.Time
}

type puncher struct {
	secret  []byte
	mu      sync.Mutex
	matches map[string]*match
}

func newPuncher(secret []byte) *puncher {
	return &puncher{secret: secret, matches: make(map[string]*match)}
}

// Returns the packets to send, so that nothing is sent while the lock is held.
func (p *puncher) handle(data []byte, remote *net.UDPAddr, now time.Time) []outgoing {
	var msg Message
	if err := json.Unmarshal(data, &msg); err != nil {
		log.Printf("Ignoring invalid JSON from %s\n", remote)
		return nil
	}
	claims, err := matchticket.Verify(msg.Ticket, p.secret, now)
	if err != nil {
		log.Printf("Ignoring request from %s: %v\n", remote, err)
		return nil
	}

	p.mu.Lock()
	defer p.mu.Unlock()

	m := p.matches[claims.MatchID]
	if m == nil {
		m = &match{}
		p.matches[claims.MatchID] = m
	}
	m.lastSeen = now
	peerAddr := m.addrs[1-claims.Slot]

	if msg.Kill {
		alreadyClosed := m.closed
		m.closed = true
		if alreadyClosed || peerAddr == nil {
			return nil
		}
		return []outgoing{{peerAddr, closedPayload(claims.MatchID, claims.UID)}}
	}

	if m.closed {
		return []outgoing{{remote, closedPayload(claims.MatchID, claims.PeerUID)}}
	}

	m.addrs[claims.Slot] = remote
	if peerAddr == nil {
		return nil
	}

	out := []outgoing{{remote, peerPayload(claims.MatchID, claims.PeerUID, peerAddr)}}
	if !m.paired {
		m.paired = true
		out = append(out, outgoing{peerAddr, peerPayload(claims.MatchID, claims.UID, remote)})
		log.Printf("Paired match %s\n", claims.MatchID)
	}
	return out
}

func peerPayload(matchID string, uid string, addr *net.UDPAddr) MatchPayload {
	return MatchPayload{Peer: Peer{UID: uid, Address: addr.IP.String(), Port: addr.Port}, MatchID: matchID}
}

func closedPayload(matchID string, closedBy string) ControlPayload {
	return ControlPayload{Kill: true, OpponentUID: closedBy, Reason: "peer-disconnected", MatchID: matchID}
}

func (p *puncher) prune(now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id, m := range p.matches {
		if now.Sub(m.lastSeen) > matchTimeout {
			delete(p.matches, id)
		}
	}
}

func (p *puncher) serve(conn *net.UDPConn) error {
	buf := make([]byte, 2048)
	for {
		n, remote, err := conn.ReadFromUDP(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			log.Println("Read error:", err)
			continue
		}
		for _, packet := range p.handle(buf[:n], remote, time.Now()) {
			go send(conn, packet)
		}
	}
}

func send(conn *net.UDPConn, packet outgoing) {
	data, err := json.Marshal(packet.payload)
	if err != nil {
		log.Println("Failed to encode reply:", err)
		return
	}
	for attempt := 1; attempt <= maxSendAttempts; attempt++ {
		if _, err = conn.WriteToUDP(data, packet.to); err == nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	log.Printf("Failed to reply to %s: %v\n", packet.to, err)
}

func main() {
	secret, err := matchticket.SecretFromEnv()
	if err != nil {
		log.Fatal(err)
	}
	conn, err := net.ListenUDP("udp", &net.UDPAddr{Port: HOLE_PUNCH_SERVER_PORT, IP: net.IPv4zero})
	if err != nil {
		log.Fatal("UDP listen error: ", err)
	}
	defer conn.Close()
	log.Println("UDP server listening on", conn.LocalAddr())

	p := newPuncher(secret)
	go func() {
		for now := range time.Tick(cleanupInterval) {
			p.prune(now)
		}
	}()
	log.Fatal(p.serve(conn))
}
