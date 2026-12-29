package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"

	"hyper-reflector-util-servers/matchticket"
)

var (
	secret = []byte(strings.Repeat("s", 32))
	now    = time.Now()
	addrA  = &net.UDPAddr{IP: net.IPv4(10, 0, 0, 1), Port: 7000}
	addrB  = &net.UDPAddr{IP: net.IPv4(10, 0, 0, 2), Port: 7000}
	addrX  = &net.UDPAddr{IP: net.IPv4(10, 0, 0, 9), Port: 7000}
)

func ticket(matchID, uid, peerUID string, slot int) string {
	claims := matchticket.Claims{MatchID: matchID, UID: uid, PeerUID: peerUID, Slot: slot, Exp: now.Add(time.Hour).UnixMilli()}
	raw, _ := json.Marshal(claims)
	body := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func request(t *testing.T, p *puncher, from *net.UDPAddr, msg Message, want ...outgoing) {
	t.Helper()
	data, _ := json.Marshal(msg)
	got := p.handle(data, from, now)
	if len(got) != len(want) {
		t.Fatalf("got %d packets %+v, want %d", len(got), got, len(want))
	}
	for i := range want {
		if got[i].to.String() != want[i].to.String() || got[i].payload != want[i].payload {
			t.Fatalf("packet %d: got %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestPairsTheTwoTicketHolders(t *testing.T) {
	p := newPuncher(secret)
	a, b := Message{Ticket: ticket("m", "a", "b", 0)}, Message{Ticket: ticket("m", "b", "a", 1)}

	request(t, p, addrA, a)
	request(t, p, addrA, a)
	request(t, p, addrB, b, outgoing{addrB, peerPayload("m", "a", addrA)}, outgoing{addrA, peerPayload("m", "b", addrB)})
	// A player whose answer was lost asks again and only that player is answered.
	request(t, p, addrA, a, outgoing{addrA, peerPayload("m", "b", addrB)})
}

func TestStrangersCannotReachAWaitingPlayer(t *testing.T) {
	p := newPuncher(secret)
	request(t, p, addrA, Message{Ticket: ticket("m", "a", "b", 0)})

	request(t, p, addrX, Message{Ticket: ticket("other", "x", "a", 1)})
	request(t, p, addrX, Message{Ticket: "forged.ticket"})
	request(t, p, addrX, Message{})
	if got := p.handle([]byte(`{"uid":"x","peerUid":"a","kill":true}`), addrX, now); got != nil {
		t.Fatalf("a request without a ticket was answered: %+v", got)
	}
	if got := p.handle([]byte("junk"), addrX, now); got != nil {
		t.Fatalf("junk was answered: %+v", got)
	}

	request(t, p, addrB, Message{Ticket: ticket("m", "b", "a", 1)},
		outgoing{addrB, peerPayload("m", "a", addrA)}, outgoing{addrA, peerPayload("m", "b", addrB)})
}

func TestClosingAMatch(t *testing.T) {
	p := newPuncher(secret)
	a, b := ticket("m", "a", "b", 0), ticket("m", "b", "a", 1)

	request(t, p, addrA, Message{Ticket: a})
	request(t, p, addrB, Message{Ticket: b, Kill: true}, outgoing{addrA, closedPayload("m", "b")})
	request(t, p, addrB, Message{Ticket: b, Kill: true})
	// If that notice was lost, the player's next request is told the match is over.
	request(t, p, addrA, Message{Ticket: a}, outgoing{addrA, closedPayload("m", "b")})

	request(t, p, addrA, Message{Ticket: ticket("rematch", "a", "b", 0)})
}

func TestOldMatchesAreForgotten(t *testing.T) {
	p := newPuncher(secret)
	request(t, p, addrA, Message{Ticket: ticket("m", "a", "b", 0)})
	p.prune(now.Add(matchTimeout))
	if len(p.matches) != 1 {
		t.Fatal("a recent match was forgotten")
	}
	p.prune(now.Add(matchTimeout + time.Second))
	if len(p.matches) != 0 {
		t.Fatal("an old match was kept")
	}
}
