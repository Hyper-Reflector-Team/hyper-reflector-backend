// Package matchticket verifies the signed match tickets issued by the websocket server
// (see src/shared/match-ticket.js, which must stay in step with this file).
package matchticket

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

const minSecretLength = 32

type Claims struct {
	MatchID string `json:"matchId"`
	UID     string `json:"uid"`
	PeerUID string `json:"peerUid"`
	Slot    int    `json:"slot"`
	Ranked  bool   `json:"ranked"`
	Exp     int64  `json:"exp"`
}

func SecretFromEnv() ([]byte, error) {
	secret := os.Getenv("MATCH_SECRET")
	if len(secret) < minSecretLength {
		return nil, fmt.Errorf("MATCH_SECRET must be set to at least %d characters", minSecretLength)
	}
	return []byte(secret), nil
}

func Verify(ticket string, secret []byte, now time.Time) (Claims, error) {
	var claims Claims
	body, signature, found := strings.Cut(ticket, ".")
	if !found {
		return claims, errors.New("malformed ticket")
	}

	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(body))
	expected := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(expected), []byte(signature)) {
		return claims, errors.New("bad signature")
	}

	decoded, err := base64.RawURLEncoding.DecodeString(body)
	if err != nil {
		return claims, err
	}
	if err := json.Unmarshal(decoded, &claims); err != nil {
		return claims, err
	}
	if now.UnixMilli() >= claims.Exp {
		return claims, errors.New("expired ticket")
	}
	if claims.MatchID == "" || claims.UID == "" || claims.PeerUID == "" || claims.UID == claims.PeerUID ||
		claims.Slot < 0 || claims.Slot > 1 {
		return claims, errors.New("incomplete ticket")
	}
	return claims, nil
}
