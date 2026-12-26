---
name: group-tabs-with-claude
actor: person with many open tabs who uses Claude Code
status: draft
last-verified: never in a real browser (unit and integration tests pass, 2026-12-24)
---

# Group all tabs with Claude

## Preconditions

- macOS or Linux, and Chrome 140 or newer (or another browser on Chromium 140 or newer).
- Claude Code is installed and signed in; Node.js is installed.
- The extension is loaded unpacked, `npm run install-host` was run, and the extension was reloaded.
- **Claude Code** is chosen in Settings and **Test AI Connection** succeeds.

## Steps

1. Optional: write standing hints in Settings under **Hints for the AI**.
2. Open the popup. The AI button reads **Organize all windows with Claude**.
3. Optional: type a hint for this run.
4. Click the button. The status counts seconds while Claude works. The popup may be closed.
5. Tabs are arranged in named groups with an emoji, in the window they were already in.
6. If the result is wrong, open the popup, click **Undo last AI grouping**, change the hint and run again.
7. Optional: switch on **Sort groups by last use** and **Show age in tab titles** in Settings.

## Success criteria

- Every unpinned, non-incognito web tab was considered, in all windows. No tab changed window.
- Hints visibly shape the groups.
- An existing group whose name still fits keeps its color and collapsed state.
- Undo restores order, membership, names, colors and collapsed state of tabs still open in the same window.
- With both last-used settings on, a tab labelled `4hr` stands before one labelled `1d` in the same group (groups with a split view are not sorted).

## Error paths

| Situation | What happens |
|---|---|
| Connector not installed | Nothing changes; the popup says to run `npm run install-host` |
| Claude signed out, or usage limit reached | Nothing changes; the popup shows Claude's own message |
| No answer in 4 minutes | Nothing changes; the popup reports the timeout |
| Tab closed, pinned or navigated during the run | That tab is skipped |
| AI button clicked again during a run | Refused with an explanation |
| Tab asleep when labels are switched on | It is loaded briefly, labelled and put back to sleep; repeated at most once a day |
| Permission for age labels refused | The setting switches back off and says why; sorting still works |

Related: [AD 001](../decisions/001-native-messaging-for-claude-code.md), [AD 002](../decisions/002-age-labels-through-page-titles.md)
