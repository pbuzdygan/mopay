# Subscriptions

Open **Subscriptions** in the sidebar or under **More** on phones. Add a **Paid** or **Trial** subscription, choose a billing cycle, and enter the start date and any charge dates you know. Price is in PLN. The monthly equivalent spreads active paid subscriptions across their billing cycles, so a yearly plan of 240 PLN contributes 20 PLN per month.

Use the header search to find a subscription in either **List** or **Calendar**. The calendar shows planned charges, trial ends and cancellation deadlines. Select a day to see its events. These are projections. Record actual payments in **Expenses**.

In **List**, sort by subscription name, billing cycle, price per cycle or next action. Click a desktop column heading to sort ascending, click again for descending, and click a third time to restore priority order. On phones, use **Sort by**. Unknown prices and unscheduled actions appear last when sorting by their columns.

For trials, enter the provider's **Cancel by** deadline. Review overdue entries and use **Keep subscription** to confirm the first actual paid charge, or cancel with the provider and then use **Mark cancelled** to archive the entry in Mopay. Use **Show archived** to see it again. A paid plan can have one cancellation deadline for its next renewal.

To remove an active or archived record, open it and choose **Delete**, then **Delete permanently**. This removes the record and its scheduled events from Mopay. Manage cancellation with the provider separately.

**Overview** shows up to two overdue or upcoming cancellation deadlines under **Subscriptions to review**. Select a row to open the subscription. **See all** opens the list when more items need attention.

**Add to calendar** downloads an all-day event for the deadline. Import it into your calendar app and set the notification there. If the date changes, update or replace the imported event. Mopay uses Europe/Warsaw when deciding what is due today.

Subscriptions belong to the database across all working years. Use the optional **Subscriptions** worksheet in [XLSX import and export](IMPORT_EXPORT.md#subscriptions) to transfer active and archived subscriptions, or use a SQLite backup to restore the full database. The full database reset deletes subscriptions.
