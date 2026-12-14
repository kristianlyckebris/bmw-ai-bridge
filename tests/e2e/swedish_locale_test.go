package e2e

import (
	"strings"
	"testing"
	"time"
)

// Swedish (sv) is the third cockpit language. Strings without a Swedish arm fall back to English,
// never to Polish, so the Polish detectors from the EN suite apply unchanged.

// TestSwedishModeHasNoPolishText mirrors TestEnglishModeHasNoPolishText for SV: panels are filled
// in PL first, then the language is switched without a reload.
func TestSwedishModeHasNoPolishText(t *testing.T) {
	srv := startUI(t, "pl", true)
	b := newBrowser(t)
	b.openPL(t, srv)

	b.click(t, `.rail-btn[data-tab="telemetry"]`)
	b.click(t, "#btn-gauge-demo")
	b.waitFor(t, "desk simulation to populate the readings table",
		`() => document.querySelectorAll('#raw-readings-grid tr').length > 0`, 10*time.Second)
	b.click(t, "#btn-gauge-demo")
	b.click(t, `.rail-btn[data-tab="esys"]`)
	b.click(t, "#btn-esys-refresh")
	b.page.WaitForTimeout(1200)

	b.selectLang(t, "sv")

	b.visitEveryView(t, func(label string) {
		assertNoPolish(t, "text in "+label, b.evalStrings(t, visibleTextJS))
		assertNoPolish(t, "attributes in "+label, b.evalStrings(t, localizableAttrsJS))
		assertNoPolish(t, "select options in "+label, b.evalStrings(t, optionTextJS))
	})

	// Not just "not Polish": the rail and headings must actually be Swedish.
	rail := b.evalStrings(t, `() => Array.from(document.querySelectorAll('.rail-btn')).map((el) => el.textContent.trim())`)
	assertContainsAny(t, "rail labels", rail, []string{"Översikt"})
	assertContainsAny(t, "rail labels", rail, []string{"Säkerhet"})

	b.assertNoPageErrors(t)
}

// TestServerNarrationIsSwedish checks that the server's title_sv/detail_sv arms reach the MCP stream.
func TestServerNarrationIsSwedish(t *testing.T) {
	srv := startUI(t, "pl", true)
	b := newBrowser(t)
	b.openPL(t, srv)
	b.selectLang(t, "sv")

	b.waitFor(t, "the seeded MCP events to reach the stream",
		`() => document.querySelectorAll('#mcp-timeline .stream-row').length >= 3`, 20*time.Second)

	rows := b.evalStrings(t, `() => Array.from(document.querySelectorAll('#mcp-timeline .stream-row'))
      .map((r) => r.innerText.replace(/\s+/g, ' ').trim())`)
	assertNoPolish(t, "#mcp-timeline rows", rows)
	assertContainsAny(t, "DTC lookup narration", rows, []string{"Analyserar felkod 8041B6"})
	assertContainsAny(t, "SafetyGate block narration", rows, []string{"SafetyGate stoppade åtgärden"})
	assertContainsAny(t, "live TAL flash narration", rows, []string{"LIVE-PROGRAMMERING", "TAL"})

	joined := strings.Join(rows, "\n")
	if strings.Contains(joined, "Analysing DTC fault") {
		t.Error("DTC narration fell back to English in SV mode")
	}
	b.assertNoPageErrors(t)
}

// TestSwedishQueryParameterAndPersistence covers ?lang=sv, <html lang> and the saved choice.
func TestSwedishQueryParameterAndPersistence(t *testing.T) {
	srv := startUI(t, "pl", false)
	b := newBrowser(t)
	b.open(t, srv, "lang=sv")
	if got := b.evalString(t, `() => document.documentElement.lang`); got != "sv" {
		t.Fatalf("?lang=sv: <html lang> = %q", got)
	}
	if got := b.evalString(t, `() => document.querySelector('#btn-lang-sv').getAttribute('aria-pressed')`); got != "true" {
		t.Errorf("SV button aria-pressed = %q, want true", got)
	}
	b.open(t, srv, "")
	if got := b.evalString(t, `() => document.documentElement.lang`); got != "sv" {
		t.Errorf("after reload without ?lang: <html lang> = %q, want the saved sv", got)
	}
	b.assertNoPageErrors(t)
}
