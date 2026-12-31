package main

import "testing"

func TestNativeRateBudget(t *testing.T) {
	b := newRateBudget(12000000)
	if b.observe(9) || !b.observe(10) || b.current != 9000000 {
		t.Fatal("expected sustained loss to lower the rate")
	}
	if b.observe(0) || b.observe(0) || !b.observe(0) || b.current <= 9000000 {
		t.Fatal("expected clean reports to recover gradually")
	}
	for i := 0; i < 100; i++ {
		b.observe(100)
	}
	if b.current != 1500000 || b.height(2160) != 720 {
		t.Fatal(b.current)
	}
	for i := 0; i < 100; i++ {
		b.observe(0)
	}
	if b.current != b.maximum || b.height(2160) != 2160 || b.height(1080) != 1080 {
		t.Fatal(b.current)
	}
}

func TestNativeHighRefresh(t *testing.T) {
	for _, fps := range []int{60, 90, 120, 144, 145} {
		c := configuration{Height: 1440, FPS: fps, Bitrate: 12000000}
		if c.validSource() != (fps <= 144) {
			t.Fatal(fps)
		}
	}
}
