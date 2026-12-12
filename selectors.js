// Every detail of the Flow page that the runner depends on lives here.
// When Google changes the page, this is the file to fix.
// Mapped on flow.google.com with the Portuguese UI; the settings popover, menus and the media page
// were mapped again after Flow moved aspect ratio into a menu and gave menus menuitemradio.
// Icon names (Material Symbols ligatures) and CSS classes are the same in every UI language,
// so nothing below depends on the interface language.

// eslint-disable-next-line no-unused-vars
const FB_SEL = {
  // Home
  newProjectButton: 'button.new-project-button',

  // Composer (bottom bar)
  promptBox: '.ProseMirror[role="textbox"]',
  settingsTrigger: 'button.settings-trigger-button',
  generateButton: 'button.generate-icon-button',
  addMenuTrigger: 'button.add-menu-trigger',
  // The agent toggle is a switch in the composer footer (aria-pressed), icon spark / spark_off
  agentChip: 'button.agent-mode-chip, [footeractions] button.switch',
  frameSlotEmpty: 'button.empty-chip',
  filledChip: '.chip-container',

  // Overlays (settings panel, menus, media picker)
  overlayPane: '.cdk-overlay-pane',
  radio: '[role="radio"]',
  // Every kind of menu entry: the aspect menu uses menuitemradio, the model menu menuitem.
  menuItem: '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
  // Image mode: aspect ratio is a dropdown inside the settings popover (video keeps radios).
  aspectMenuTrigger: 'button.aspect-ratio-menu-trigger',
  menuTrigger: 'button[aria-haspopup="menu"]',
  rangeInput: 'input[type="range"]',

  // Media picker (opened from "+" or from a Start/End frame slot)
  pickerUploadButton: 'button.sidebar-upload-btn',
  pickerAssetItem: 'button.asset-item',
  pickerAssetActive: 'asset-item-active',
  pickerAssetTitle: '.asset-title',
  pickerConfirmButton: 'button.detail-add-to-prompt-btn',
  pickerCloseButton: 'button.header-close-btn',

  // Uploads: Flow shows this drop zone while a file is dragged over the project
  dropArea: '.virtual-scroll-container',
  dropSlot: 'flow-prompt-box-drop-zone-slot',

  // Results: one batch per submitted prompt, newest on top
  batch: '.batch-container',
  batchInfo: 'flow-batch-info',
  tile: 'flow-grid-tile-container',
  pendingTile: 'flow-pending-tile',
  loadingPercent: '.loading-percentage',
  imageTile: 'flow-image-tile',
  videoTile: 'flow-video-tile',
  tileMenuTrigger: 'button.mat-mdc-menu-trigger',
  // A click on the picture opens the media page (/project/<id>/edit/<mediaId>); its header has the
  // "Baixar mídia" menu (same 1K / 2K / 4K entries as the tile menu) and "Concluir", which goes back
  // to the grid on the same page.
  mediaPage: 'flow-editor-page',
  mediaHeaderButtons: 'flow-editor-header .editor-buttons-group button',
  mediaDoneButton: 'flow-editor-header .editor-buttons-group button.mat-tonal-button',

  // Things that can get in the way
  dialog: 'mat-dialog-container',
  snackbar: 'mat-snack-bar-container, simple-snack-bar, .mat-mdc-snack-bar-label',

  icon: {
    image: 'image',
    video: 'videocam',
    frames: 'crop_free',
    elements: 'chrome_extension',
    dropdown: 'arrow_drop_down',
    download: 'download',
    moreVert: 'more_vert',
    clearPrompt: 'close',
    removeChip: 'cancel',
  },

  // Page view menu (the ⚙ button at the top right of a project).
  // The runner sets it once per page load, before the first prompt.
  view: {
    menuIcon: 'settings_2',
    panel: '.mat-mdc-menu-panel',
    toggleGroup: 'mat-button-toggle-group', // 1st = view mode (Grade/Lote), 2nd = tile size (P/M/G)
    toggleRow: '.toggle-container',
    switch: 'button[role="switch"]',
    // "Lote" (batch) view groups the outputs of each prompt under its prompt text, which is how
    // the runner finds its results. The "Grade" view has no such groups.
    batchIcon: 'campaign_all',
    // [row icon, wanted state, name for the log]
    switches: [
      ['volume_up', false, 'sound on hover'],
      ['mic', false, 'videos without audio'],
      ['visibility', true, 'tile details'],
      ['ink_eraser', true, 'clear prompt on send'],
    ],
  },

  // Flow's own "unusual activity" refusal on a tile (no credits spent). Seen in practice:
  // "Falha · Notamos uma atividade incomum. As extensões do navegador que modificam a página podem
  // causar problemas." Text, so one pattern per UI language.
  unusualActivity: /atividade incomum|unusual activity|actividad inusual|ungewöhnliche aktivität|activité inhabituelle|attività insolita|ongebruikelijke activiteit/i,

  // Video duration slider: position 0 = 3 s ... position 12 = 15 s (8 s sat at position 5).
  durationMinSeconds: 3,
};
