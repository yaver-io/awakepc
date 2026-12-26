package main

// The data allowance of a box: what its tunnel may still carry.
//
// Mirrors backend/convex/boxPolicy.ts: 10 GB a month for 10 years from the
// first pairing of the box id, then bought packs. The box reports the bytes
// its tunnel carried in its status message (boxstatus.go); this service adds
// them up and stops issuing grants at zero. A grant lives 5 minutes, so a
// screen that is open when the allowance runs out ends within 5 minutes.

import (
	"time"

	"github.com/yaver-io/signin/internal/store"
)

const (
	gigabyte          = int64(1_000_000_000)
	includedPerMonth  = 10 * gigabyte
	includedYears     = 10
	maxBytesPerReport = 9 * gigabyte // more than an hour at 20 Mbit/s: a broken counter
)

type allowance struct {
	Month         string `json:"month"`
	IncludedBytes int64  `json:"includedBytes"`
	UsedBytes     int64  `json:"usedBytes"`
	PackBytes     int64  `json:"packBytes"`
	LeftBytes     int64  `json:"leftBytes"`
	IncludedUntil int64  `json:"includedUntil"`
}

func monthOf(t time.Time) string { return t.UTC().Format("2006-01") }

func useStart(u store.Use, pairedAt int64) int64 {
	if u.StartedAt > 0 {
		return u.StartedAt
	}
	return pairedAt
}

func includedUntil(startedAt int64) int64 {
	return time.Unix(startedAt, 0).UTC().AddDate(includedYears, 0, 0).Unix()
}

func allowanceOf(u store.Use, pairedAt int64, now time.Time) allowance {
	until := includedUntil(useStart(u, pairedAt))
	inc := int64(0)
	if now.Unix() < until {
		inc = includedPerMonth
	}
	used := int64(0)
	if u.Month == monthOf(now) {
		used = u.UsedBytes
	}
	left := max(0, inc-used) + max(0, u.PackBytes)
	return allowance{Month: monthOf(now), IncludedBytes: inc, UsedBytes: used, PackBytes: max(0, u.PackBytes), LeftBytes: left, IncludedUntil: until}
}

// countTunnelBytes takes the box's own counter (bytes through its tunnel since
// it started, bootID names that start) and adds what is new to this month.
func countTunnelBytes(u store.Use, pairedAt int64, bootID string, counter int64, now time.Time) store.Use {
	if u.StartedAt == 0 {
		u.StartedAt = pairedAt
	}
	add := counter
	if u.LastBootID == bootID {
		add = counter - u.LastBytes
	}
	if add < 0 {
		add = 0 // a counter that went down: start counting from here
	}
	add = min(add, maxBytesPerReport)
	a := allowanceOf(u, pairedAt, now)
	free := max(0, a.IncludedBytes-a.UsedBytes)
	u.Month = monthOf(now)
	u.UsedBytes = a.UsedBytes + add
	u.PackBytes = max(0, u.PackBytes-max(0, add-free))
	u.LastBootID = bootID
	u.LastBytes = counter
	return u
}
