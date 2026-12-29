package matchticket

import (
	"strings"
	"testing"
	"time"
)

// Signed by src/shared/match-ticket.js, so a change to either side's format fails here.
const nodeTicket = "eyJtYXRjaElkIjoibTEiLCJ1aWQiOiJhIiwicGVlclVpZCI6ImIiLCJzbG90IjoxLCJyYW5rZWQiOnRydWUsImV4cCI6NDAwMDAxNDQwMDAwMH0.v-zgHGtAo3_dRXS0AWJD8y5jsAPjnxxzDwEhFB3pVqI"

var (
	secret = []byte(strings.Repeat("x", 32))
	now    = time.UnixMilli(4_000_000_000_000)
)

func TestAcceptsATicketSignedByNode(t *testing.T) {
	claims, err := Verify(nodeTicket, secret, now)
	if err != nil {
		t.Fatal(err)
	}
	want := Claims{MatchID: "m1", UID: "a", PeerUID: "b", Slot: 1, Ranked: true, Exp: now.Add(4 * time.Hour).UnixMilli()}
	if claims != want {
		t.Fatalf("got %+v, want %+v", claims, want)
	}
}

func TestRejectsBadTickets(t *testing.T) {
	body, signature, _ := strings.Cut(nodeTicket, ".")
	for name, ticket := range map[string]string{
		"empty":           "",
		"no signature":    body,
		"blank signature": body + ".",
		"changed body":    "A" + body[1:] + "." + signature,
		"extra part":      nodeTicket + ".x",
	} {
		if _, err := Verify(ticket, secret, now); err == nil {
			t.Errorf("%s ticket was accepted", name)
		}
	}
	if _, err := Verify(nodeTicket, []byte(strings.Repeat("y", 32)), now); err == nil {
		t.Error("ticket signed with another secret was accepted")
	}
	if _, err := Verify(nodeTicket, secret, now.Add(4*time.Hour)); err == nil {
		t.Error("expired ticket was accepted")
	}
}
