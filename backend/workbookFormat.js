export const GLOBAL_SHEETS = {
  savings: {
    name: 'Savings',
    headers: ['Row type', 'Goal key', 'Goal name', 'Target (PLN)', 'Item name', 'Amount (PLN)'],
    instructions: 'Enter one Goal row per goal. Add Item rows with the same Goal key. A blank target means no target.',
  },
  subscriptions: {
    name: 'Subscriptions',
    headers: ['Name', 'Type', 'Cycle (months)', 'Start date', 'Price (PLN)', 'First charge date',
      'Cancel by', 'Trial end date', 'Management URL', 'Notes', 'Cancelled on'],
    instructions: 'Use dates as YYYY-MM-DD. Paid requires price and first charge date. Trial requires Cancel by.',
  },
};

export const globalSheetTitle = (name) => `Mopay ${name}`;
export const ledgerExportTitle = (year) => `Mopay Export - ${year}`;
export const NOTE_ONLY_TAG_FILL = 'FEFEFE';
