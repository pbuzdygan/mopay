# Subscriptions

Initial release scope and scheduling rules for the local development build.

## Intended outcome

Give users one place to track recurring digital subscriptions and act before a trial or paid plan renews. A user can add a subscription, find it by name, see its price and billing cycle, and find its next charge and cancellation deadline in a monthly calendar.

## Placement and screens

- Add **Subscriptions** below **Savings** in the desktop sidebar. On mobile, add **Subscriptions** near the top of **More** and keep the bottom navigation at five buttons. The section opens its own screen and uses its own calendar month. Switching the working year does not change subscription data or move the calendar.
- Reuse the page header and search from the ledger. **Add subscription** is the primary action. Place **List** and **Calendar** next to search in the desktop header. On mobile, use an icon toggle in the top bar, including while search is open. Both views share the same search query and keyboard shortcuts.
- Default to **List**. Columns are **Subscription**, **Cycle**, **Price per cycle**, and **Next action**. Draw attention first to overdue review items and cancellation deadlines within seven days. Sort the remaining rows by next action. Unresolved actions stay visible until the user deals with them. A separate **Archived** filter keeps cancelled items accessible.
- Above the list, show a compact summary of active paid subscriptions, current trials, and **Monthly equivalent**. The latter is a budgeting estimate for active paid subscriptions. For example, 240 PLN annually contributes 20 PLN and 90 PLN quarterly contributes 30 PLN. Round the displayed total after summing. The estimate excludes trials pending confirmation and archived items. Use PLN in the first version. Calculate the summary from the whole active list, regardless of search.
- **Calendar** opens on the current month with previous, next and **Today** controls. Distinguish **Cancel by**, **Trial ends** when that date is known and useful, and **Planned charge** by text as well as color. Mark the first possible trial charge as such. Clicking a day shows its events. Clicking an event opens subscription details. On phones, use a compact month grid with day markers and the selected day's agenda below it.
- Use a dialog for adding a subscription and the existing compact panel or bottom sheet pattern for its details. Show the start date, payment schedule and cancellation dates there. Offer an optional management link and notes. Validate management links and open them in the user's browser.

## Form and scheduling rules

| Field | Paid subscription | Trial |
| --- | --- | --- |
| Name and start date | Required | Required |
| Price and cycle | Required in PLN. Monthly, quarterly, yearly | Price and cycle after trial. Allow an unknown price |
| Date that anchors the cycle | First charge date, suggested from start date and editable | First possible charge date, entered explicitly if known |
| Trial end | — | Optional when it differs from first possible charge |
| Cancel by | Optional explicit date for the next renewal | Required. Prefill one calendar day before the first possible charge when available. Ask the user to confirm or edit the suggestion |
| Management link and notes | Optional | Optional |

- Keep the cancellation deadline and charge date separate. A paid plan's optional deadline applies to one renewal in the first version. Users can update it for later renewals. The deadline must not follow the charge it applies to. Ask for the provider's actual deadline when known.
- Calculate monthly, quarterly and yearly dates from the original charge date. Clamp to the last valid day of short months and restore the anchor day when it exists. For example, a monthly plan anchored on January 31 renews on February 28 and March 31 in a non-leap year. Use date-only fields and Europe/Warsaw for today's date.
- Once a trial's decision deadline or first possible charge passes, ask the user to review it. **Keep subscription** confirms conversion using the first actual paid charge date and cycle, with any known inputs prefilled. **Mark cancelled** archives the item and removes future alerts and projected charges. Mopay records the decision from the user. Cancellation takes place with the provider.
- Calendar charges are projections from the current schedule. Treat an elapsed date as a scheduled event without inferring payment. A trial shows its deadline and known first possible charge. Additional recurring charges enter the calendar after the user confirms the paid subscription.

## Reminders and scope

- Include an in-app alert for upcoming or overdue cancellation decisions. Add **Add to calendar** for the cancellation deadline in the first version. Export a single downloadable calendar event and let the user's calendar handle notification timing. An imported event is a snapshot, so changes in Mopay need a fresh export and old events may need removal.
- Revisit one opt-in server-side notification channel if people need reminders outside their calendars. Reliable delivery would require scheduling, idempotency, retries and time zone handling. Leave feeds, complex categories, currency conversion, provider integrations, and analytics for later.
- Expenses remains the record of booked amounts. Track subscription estimates independently and keep automatic Expense entry creation and linked payment history out of the first version.

## Implementation sequence and acceptance checks

1. Add a subscription model and authenticated API without a working-year foreign key. Use the existing app write guards and protected monetary storage. Store prices in integer minor units with an explicit currency. Decide how records are covered by backups and the full database reset. An upgrade should create empty subscription storage. The existing per-year XLSX format remains scoped to ledger years.
2. Implement the shared occurrence and due-date rules. Test zero and unknown prices, year-boundary renewals, non-leap and leap February, end-of-month anchoring, overdue review, conversion, and cancellation. Verify that working-year copy and deletion preserve subscriptions.
3. Implement navigation, search, list, the add/edit dialog and the responsive calendar. Verify desktop and mobile empty states, keyboard navigation, failed saves, action ordering, calendar navigation and the same search results in both views. Confirm demo-mode write denial and normal session and reset behavior.
4. Verify calendar event export with a synthetic title, correct calendar date and escaped text. Include the difference between projected and booked amounts in the user-facing help.

## References

- Wallos documents subscription tracking, sorting, currencies, notifications and statistics. It informs the feature choices. [Wallos project README](https://github.com/ellite/Wallos#features)
- Existing Mopay patterns for [desktop navigation](../../frontend/src/components/shell/Sidebar.tsx), [mobile More menu](../../frontend/src/components/mobile/MobileTabBar.tsx), [page header](../../frontend/src/components/shell/PageHeader.tsx), and [shared search](../../frontend/src/components/shell/useShell.ts).
- [Project verification and deployment constraints](../PROJECT.md) and [security baseline](../SECURITY.md).
