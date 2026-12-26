/* Drawer view state. Shared by the UI modules only: no module outside src/ui
 * imports this (asserted by tests/layering.test.mjs). */
export const uiState = {
  rootDrawer: null,
  rootOpen: false,
  activeRootTab: 'inventory',
  settingsSection: 'record',
  itemFilter: 'all',
  itemSort: 'default',
  rootItemPage: 0,
  rootSkillPage: 0,
  rootMonsterPage: 0,
  managerPage: 0,
  managerDeleteArmed: '',
  rootClickBindings: [],
  panelOpen: false,
  allowDrawerOverSettings: false,
  backupOpen: false,
  cleanupArmed: false,
  storageCleanupArmed: false,
  historyView: { open: false, key: '', domain: 'item', filter: 'recent', selected: null, page: 0 },
  historyRows: [],
  powerButtonState: null,
  badgeDeltaSeen: '',
  // The entry whose detail is open, and what its control bar shows: '', 'more' or 'swap'.
  openEntity: null,
  detailMode: '',
  query: ''
};
