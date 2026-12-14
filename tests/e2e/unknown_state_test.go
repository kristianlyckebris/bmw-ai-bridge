package e2e

import (
	"strings"
	"testing"
	"time"

	"github.com/playwright-community/playwright-go"
)

// The header strip (KL30 voltage, RPM, road speed, shield pill) is what an operator glances at to
// decide whether the car is safe to work on. "0 rpm", "0 km/h" and a green "Bus free" are exactly the
// values that mean "safe", so none of them may be shown when the cockpit has not actually received
// them. These tests pin that rule for the cases where the cockpit has no fresh state: before the
// first snapshot, when the snapshot has no shield_state, and after the SSE stream drops.

// holdRoute leaves every matching request pending, so the page behaves as if the server is slow to
// answer rather than refusing (a refusal takes a different, already-handled error path).
func holdRoute(t *testing.T, b *browser, pattern string) {
	t.Helper()
	if err := b.page.Route(pattern, func(route playwright.Route) {}); err != nil {
		t.Fatalf("route %s: %v", pattern, err)
	}
}

func abortRoute(t *testing.T, b *browser, pattern string) {
	t.Helper()
	if err := b.page.Route(pattern, func(route playwright.Route) { _ = route.Abort() }); err != nil {
		t.Fatalf("route %s: %v", pattern, err)
	}
}

type pillState struct {
	Class string
	Text  string
}

func (b *browser) shieldPill(t *testing.T) pillState {
	t.Helper()
	cls := b.evalString(t, `() => document.querySelector('#shield-pill').className`)
	txt := b.evalString(t, `() => document.querySelector('#shield-text').textContent.trim()`)
	return pillState{Class: cls, Text: txt}
}

func assertPillUnknown(t *testing.T, where string, p pillState) {
	t.Helper()
	if strings.Contains(p.Class, "state-ok") || !strings.Contains(p.Class, "state-warn") {
		t.Errorf("%s: shield pill class = %q, want state-warn and not state-ok", where, p.Class)
	}
	if !strings.Contains(p.Text, "unknown") {
		t.Errorf("%s: shield pill text = %q, want a \"Bus status unknown\" label", where, p.Text)
	}
}

// TestHeaderIsUnknownBeforeFirstSnapshot holds /api/state and the SSE stream open, so the page shows
// only what index.html and boot() paint before any data arrives.
func TestHeaderIsUnknownBeforeFirstSnapshot(t *testing.T) {
	srv := startUI(t, "pl", false)
	b := newBrowser(t)
	holdRoute(t, b, "**/api/state*")
	holdRoute(t, b, "**/api/events/stream*")
	// open() waits for network idle, which never comes while /api/state is held.
	if _, err := b.page.Goto(srv.baseURL+"/?lang=en", playwright.PageGotoOptions{
		WaitUntil: playwright.WaitUntilStateLoad,
		Timeout:   playwright.Float(30000),
	}); err != nil {
		t.Fatalf("Goto: %v", err)
	}
	b.waitFor(t, "boot() to populate the telemetry presets",
		`() => document.querySelectorAll('#gauge-preset option').length > 0`, 20*time.Second)

	assertPillUnknown(t, "before the first snapshot", b.shieldPill(t))
	for _, id := range []string{"top-volt", "top-rpm", "top-speed"} {
		got := b.evalString(t, `() => document.querySelector('#`+id+`').textContent.trim()`)
		if strings.HasPrefix(got, "0") {
			t.Errorf("#%s = %q before any snapshot; an unmeasured value must not read as 0", id, got)
		}
	}
	b.assertNoPageErrors(t)
}

// TestMissingShieldStateIsNotFree serves a snapshot whose shield verdict has no shield_state. The
// header pill and the Safety view's arbiter badge both used to default it to CLEAR.
func TestMissingShieldStateIsNotFree(t *testing.T) {
	srv := startUI(t, "pl", false)
	b := newBrowser(t)
	routeStateWithShield(t, b, srv, map[string]any{"live_polling_allowed": false})
	holdRoute(t, b, "**/api/events/stream*")
	b.open(t, srv, "lang=en")

	assertPillUnknown(t, "snapshot without shield_state", b.shieldPill(t))

	b.gotoView(t, "safety")
	badge := b.evalString(t, `() => document.querySelector('#arb-state-badge').className + ' | ' + document.querySelector('#arb-state-badge').textContent.trim()`)
	if strings.Contains(badge, "tag-ok") || strings.Contains(badge, "Free") {
		t.Errorf("arbiter badge = %q, want an unknown/warning state", badge)
	}
	rows := b.evalString(t, `() => document.querySelector('#arbiter-details').textContent`)
	if strings.Contains(rows, "CLEAR") || strings.Contains(rows, "clear") || strings.Contains(rows, "none (free)") {
		t.Errorf("arbiter details claim a clear or free bus without a shield state:\n%s", rows)
	}
	b.assertNoPageErrors(t)
}

// TestLanguageSwitchKeepsBusUnknownAfterStreamLoss loads a CLEAR snapshot, then lets the SSE stream
// fail. A language switch used to repaint the last CLEAR snapshot, turning the pill green again while
// the cockpit had no live state.
func TestLanguageSwitchKeepsBusUnknownAfterStreamLoss(t *testing.T) {
	srv := startUI(t, "pl", false)
	b := newBrowser(t)
	b.allowPageError("api/events/stream", "ERR_FAILED")
	routeStateWithShield(t, b, srv, clearShield())
	abortRoute(t, b, "**/api/events/stream*")
	b.open(t, srv, "lang=en")

	b.waitFor(t, "the SSE error handler to mark the bus unknown",
		`() => document.querySelector('#shield-text').textContent.includes('no SSE')`, 15*time.Second)
	assertPillUnknown(t, "after the stream dropped", b.shieldPill(t))

	b.selectLang(t, "pl")
	b.selectLang(t, "en")
	assertPillUnknown(t, "after a language switch with the stream down", b.shieldPill(t))
	b.assertNoPageErrors(t)
}

// TestPeaksAreNotZeroBeforeSamples checks the telemetry summary before any sample: max RPM and max
// speed started at 0 and rendered "0 rpm" / "0 km/h".
func TestPeaksAreNotZeroBeforeSamples(t *testing.T) {
	srv := startUI(t, "pl", false)
	b := newBrowser(t)
	b.open(t, srv, "lang=en")
	b.gotoView(t, "telemetry")
	for _, id := range []string{"pk-rpm", "pk-speed"} {
		got := b.evalString(t, `() => document.querySelector('#`+id+`').textContent.trim()`)
		if strings.HasPrefix(got, "0") {
			t.Errorf("#%s = %q with no samples; want N/A", id, got)
		}
	}
	b.assertNoPageErrors(t)
}
