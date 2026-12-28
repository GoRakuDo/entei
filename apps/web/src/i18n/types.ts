/**
 * Entei i18n — Type Definitions
 * -----------------------------------------------------------------------------
 * PHASE0.md 8.192: locale is fixed to `id | ja | en`. The same type is used by
 * `<html lang>`, translation dictionaries, document metadata, and localStorage
 * validation. URL is never used as a locale input.
 * ---------------------------------------------------------------------------*/

/** Allowed locale values. Initial / fallback locale is `id` (Bahasa Indonesia). */
export type Locale = 'id' | 'ja' | 'en';

/** Language Selector option labels, shown in each language's own name (8.205). */
export const LOCALE_LABELS: Record<Locale, string> = {
  id: 'Bahasa Indonesia',
  ja: '日本語',
  en: 'English',
};

/** Initial / fallback locale when preference is absent, invalid, or corrupted. */
export const DEFAULT_LOCALE: Locale = 'id';

/** localStorage key with schema version suffix (PHASE0.md 8.219). */
export const PREFERENCES_KEY = 'entei.preferences.v1';

/** Current Preference schema version. Bump when the shape changes. */
export const PREFERENCES_SCHEMA_VERSION = 1;

/** Shape of the persisted Preference JSON (PHASE0.md 8.212-217). */
export interface LocalePreference {
  schemaVersion: number;
  locale: Locale;
}

/**
 * Metadata shown in `<title>` and `<meta name="description">` per locale.
 * Updated dynamically by the locale switcher when the user changes language.
 */
export interface DocumentMetadata {
  title: string;
  description: string;
}

/** Full dictionary shape. All three locales must have the same keys. */
export interface Dictionary {
  hub: {
    systemLabel: string;
    lead: string;
  };
  player: {
    title: string;
    description: string;
    cta: string;
  };
  playerUI: {
    selectMediaTitle: string;
    selectMediaDesc: string;
    chooseMedia: string;
    chooseSubtitle: string;
    changeSubtitle: string;
    subtitles: string;
    noSubtitlesLoaded: string;
    /** Shown while a native torrent subtitle relay is being fetched. */
    preparingSubtitles: string;
    shortcuts: string;
    shortcutsTitle: string;
    shortcutsDesc: string;
    showShortcutsAriaLabel: string;
    dialogClose: string;
    subtitleWarnings: string;
    unsupportedFormat: string;
    failedToRead: string;
    failedToLoadAudio: string;
    failedToLoadVideo: string;
    // P1.2: Distinct native decode error labels (never expose raw MediaError.message)
    videoDecodeError: string;
    audioDecodeError: string;
    cuesCount: string;
    seekTo: string;
    playLabel: string;
    pauseLabel: string;
    volumeLabel: string;
    linePrefix: string;
    shortcutPlayPause: string;
    shortcutPrevCue: string;
    shortcutNextCue: string;
    shortcutSeekHome: string;
    shortcutSlowDown: string;
    shortcutSpeedUp: string;
    // P1.1 Custom Controls
    timelineToggle: string;
    timelineShow: string;
    timelineHide: string;
    settingsLabel: string;
    settingsTitle: string;
    /** Generic settings title for the global (TopBar) settings dialog. */
    settingsTitleGlobal: string;
    settingsSubtitles: string;
    settingsShortcuts: string;
    subtitlesLoadedStatus: string;
    subtitlesNotLoadedStatus: string;
    seekAriaLabel: string;
    muteAriaLabel: string;
    unmuteAriaLabel: string;
    showVolume: string;
    hideVolume: string;
    volumeSliderAriaLabel: string;
    rateLabel: string;
    rateAriaLabel: string;
    /** Close action of the Android speed sheet / dialog ("Tutup"). */
    rateCloseLabel: string;
    fullscreenEnter: string;
    fullscreenExit: string;
    fullscreenError: string;
    fullscreenUnavailable: string;
    controlsShow: string;
    controlsHide: string;
    // P1.3a.2: Caption display mode cycle
    captionModeVisible: string;
    captionModeBlurred: string;
    captionModeHidden: string;
    // AM-1: Settings Modal tabs
    settingsTabShortcut: string;
    settingsTabAnki: string;
    // P2.1: Subtitle Appearance Settings tab
    settingsTabSubtitle: string;
    subtitleAppearance: string;
    subtitleFontSize: string;
    subtitleTextColor: string;
    subtitleBackgroundColor: string;
    subtitleBackgroundOpacity: string;
    subtitleBackgroundPadding: string;
    subtitleVerticalPosition: string;
    subtitleReset: string;
    subtitleSyncMode: string;
    subtitleSyncSubtitle: string;
    subtitleSyncAudio: string;
    subtitleSyncAuto: string;
    subtitleSyncSubtitleDesc: string;
    subtitleSyncAudioDesc: string;
    subtitleSyncAutoDesc: string;
    subtitleSyncButton: string;
    subtitleSyncButtonLabel: string;
    subtitleSyncSuccess: string;
    subtitleSyncNoReference: string;
    subtitleSyncNoSubtitle: string;
    /** A sync task threw; the raw error goes to the trace, not the toast. */
    subtitleSyncFailed: string;
    /** Audio-based subtitle sync is unavailable for this file's container. */
    subtitleSyncAudioUnavailable: string;
    /** Embedded subtitle track too sparse; falling back to audio sync. */
    subtitleSyncEmbeddedTooSparse: string;
    /** No media source at all (no path/URL) — nothing to sync audio against. */
    subtitleSyncMediaUnavailable: string;
    // P1: jimaku.cc subtitle integration
    jimakuHeading: string;
    jimakuDesc: string;
    jimakuApiKeyLabel: string;
    jimakuApiKeyPlaceholder: string;
    jimakuShow: string;
    jimakuHide: string;
    jimakuClear: string;
    jimakuAutoLoadLabel: string;
    jimakuAutoLoadDesc: string;
    jimakuRateLimit: string;
    jimakuAuthError: string;
    jimakuKeyMissing: string;
    // Nadeshiko: nuance / sentence search (docs/NADESHIKO_INTEGRATION.md §3)
    contextTabLabel: string;
    contextSearchPlaceholder: string;
    contextSearchButton: string;
    contextSearchAriaLabel: string;
    contextEmpty: string;
    contextKeyMissing: string;
    contextKeyInputPlaceholder: string;
    contextKeySave: string;
    contextKeySaveFailed: string;
    contextInvalidKey: string;
    contextRateLimited: (seconds: number) => string;
    contextQuotaExceeded: string;
    contextNetworkError: string;
    contextGenericError: string;
    contextContextLoading: string;
    contextContextFailed: string;
    contextAudioPlay: string;
    contextAudioStop: string;
    contextNoTimestamp: string;
    /** Pagination status: more results are being fetched. */
    contextLoadingMore: string;
    /** Pagination error: manual retry button label. */
    contextRetry: string;
    /** Sentinel rendered when the server reports no more pages. */
    contextEndOfResults: string;
    // P4: jimaku search modal (mockup redesign)
    jimakuSearchTitle: string;
    jimakuSearchEpisode: string;
    jimakuSearchButton: string;
    jimakuSearchAnimeToggle: string;
    jimakuSearchDramaToggle: string;
    jimakuSearchResultsEmpty: string;
    jimakuSearchFilesEmpty: string;
    jimakuSearchFilesLabel: string;
    jimakuSearchSelectEntry: string;
    jimakuSearchOpenButton: string;
    jimakuSearchNoKey: string;
    jimakuOpenSettings: string;
    jimakuSearchBack: string;
    // AM-5: Anki Fields tab
    ankiConnect: string;
    ankiConnectDesc: string;
    ankiEndpointLabel: string;
    ankiStatusConnected: string;
    ankiStatusRetrying: string;
    ankiConnecting: string;
    ankiErrorUnavailable: string;
    ankiErrorCors: string;
    ankiErrorCorsHint: string;
    ankiErrorPermission: string;
    ankiErrorApiKey: string;
    ankiErrorUnknown: string;
    ankiApiKeyLabel: string;
    ankiApiKeyPlaceholder: string;
    ankiDeckLabel: string;
    ankiDeckPlaceholder: string;
    ankiNoDecks: string;
    ankiNoteTypeLabel: string;
    ankiNoteTypePlaceholder: string;
    ankiNoNoteTypes: string;
    ankiFieldSentence: string;
    ankiFieldDefinition: string;
    ankiFieldImage: string;
    ankiFieldAudio: string;
    ankiFieldWord: string;
    ankiFieldSource: string;
    ankiFieldTags: string;
    ankiTagsPlaceholder: string;
    ankiFieldRequired: string;
    ankiFieldOptional: string;
    ankiDenChouPresetTitle: string;
    ankiDenChouPresetDesc: string;
    ankiDenChouPresetApply: string;
    ankiNoFields: string;
    ankiSelectNoteTypeFirst: string;
    // AM-2: Screenshot capture
    screenshotCaptureLabel: string;
    screenshotPreviewTitle: string;
    screenshotRetry: string;
    screenshotClose: string;
    screenshotError: string;
    screenshotErrorMetadata: string;
    screenshotNoPreview: string;
    screenshotCapturing: string;
    // AM-3: Audio clip capture
    audioClipCaptureLabel: string;
    audioClipPreviewTitle: string;
    audioClipRetry: string;
    audioClipClose: string;
    audioClipError: string;
    audioClipErrorNoCue: string;
    audioClipErrorUnsupported: string;
    audioClipNoPreview: string;
    audioClipRecording: string;
    audioClipPlay: string;
    audioClipPause: string;
    // AM-4: Mining Preview
    mineButtonLabel: string;
    mineButtonCapturing: string;
    mineButtonDisabled: string;
    mineRowLabel: string;
    mineRowDisabled: string;
    // File open
    fileOpenLabel: string;
    miningPreviewTitle: string;
    miningPreviewSentence: string;
    miningPreviewSource: string;
    miningPreviewScreenshot: string;
    miningPreviewAudio: string;
    miningPreviewRange: string;
    miningPreviewCancel: string;
    miningPreviewClose: string;
    miningPreviewScreenshotUnavailable: string;
    miningPreviewAudioError: string;
    miningPreviewScreenshotError: string;
    miningPreviewCapturing: string;
    miningPreviewRefreshing: string;
    miningPreviewRangeInvalid: string;
    miningZoomIn: string;
    miningZoomOut: string;
    // AM-6a/b: Export controls
    exportModeNew: string;
    exportModeUpdate: string;
    exportSendNew: string;
    exportNoCandidate: string;
    exportSuccess: string;
    exportError: string;
    exportSendDisabledNoConnection: string;
    exportSendDisabledInvalidPreset: string;
    exportSendDisabledNoSentence: string;
    exportSendDisabledNoWord: string;
    exportSendDisabledRequestActive: string;
    exportRejectedCanAdd: string;
    miningExportAddedToast: string;
    miningExportUpdatedToast: string;
    appendSelectLabel: string;
    appendDialogTitle: string;
    appendDialogDescription: string;
    appendSearchPlaceholder: string;
    appendSearchButton: string;
    appendSearching: string;
    appendNoResults: string;
    appendSearchError: string;
    appendWordLabel: string;
    appendSentenceLabel: string;
    appendDeckLabel: string;
    appendSuccess: string;
    appendPartialFailure: string;
    appendAllFailed: string;
    appendSelectedCount: (count: number) => string;
    mediaModeImage: string;
    mediaModeVideo: string;
    mediaModeUnsupported: string;
    rightPanelTabsLabel: string;
    rightPanelTabCaptions: string;
    // P2.1: Play mode
    playModeNormal: string;
    playModeCondensed: string;
    playModeFastForward: string;
    playModeLabel: string;
    // Native torrent URI dialog.
    magnetInputLabel: string;
    magnetInputPlaceholder: string;
    magnetInputLabelTitle: string;
    magnetErrorInvalid: string;
    magnetInputSubmit: string;
    magnetInputErrorGeneric: string;
    magnetInputErrorMetadataTimeout: string;
    magnetCheckMetadata: string;
    magnetNoVideoError: string;
    magnetSelectSubmit: string;
    magnetCancel: string;
    // Torrent file browser table headers and labels.
    magnetTableFileName: string;
    magnetTableSize: string;
    magnetFileKindVideo: string;
    magnetFileKindSubtitle: string;
    magnetFileKindFolder: string;
    magnetFileKindOther: string;
    magnetTableNavUp: string;
    magnetNoVideosInFolder: string;
    magnetBreadcrumbLabel: string;
    magnetBreadcrumbRoot: string;
    /** Localized copy shown while the torrent relay waits for its first frame. */
    torrentPreparingVideo: string;
    /** Localized copy shown while the native (mpv) engine warms up and the
     *  first frame has not been painted yet (Stream Now black-screen wait). */
    nativePreparingVideo: string;
    // Native YouTube URL source dialog.
    /** Firefox-unsupported toast (player blocks Firefox for video playback). */
    firefoxUnsupported: string;
    youtubeInputLabel: string;
    youtubeInputTitle: string;
    /** Visible field label above the URL row. */
    youtubeInputFieldLabel: string;
    /** Dialog cancel button. */
    youtubeInputCancel: string;
    youtubeInputPlaceholder: string;
    youtubeInputSubmit: string;
    youtubeInputErrorInvalid: string;
    youtubeInputErrorGeneric: string;
    // YouTube resolution selector (video mode only) + clean-install prompt.
    /** Visible group label above the resolution selector. */
    youtubeResolutionLabel: string;
    /** 1080p option label. */
    youtubeResolution1080: string;
    /** 720p option label. */
    youtubeResolution720: string;
    /** Submit-button copy shown while yt-dlp is being auto-installed. */
    youtubeInstalling: string;
    // Tracker (IMMERSION_TRACKER Stage 2b)
    trackerLabel: string;
    trackerOn: string;
    trackerOff: string;
    trackerAriaLabel: string;
    trackerEnabledAriaDescription: string;
    trackerDisabledAriaDescription: string;
  };
  reader: {
    title: string;
    description: string;
    status: string;
  };
  privacy: {
    local: string;
  };
  thanksTo: {
    heading: string;
    sub: string;
  };
  nav: {
    backToGorakudo: string;
    backToHome: string;
    skipToMain: string;
    /** Visible label for Home destination in nav */
    destinationHome: string;
    /** Visible label for the Immersion Tools drawer trigger (MODULE_ARCHITECTURE.md
     *  §4.1: the direct Player link was replaced by the tools drawer). */
    destinationTools: string;
    /** Visible label for the Profile destination in the desktop pill. */
    destinationProfile: string;
    /** Visible label for Settings destination in nav (opens settings modal) */
    destinationSettings: string;
    /** Accessible name for desktop reveal-pill nav landmark */
    desktopNavLabel: string;
    /** Accessible name for mobile floating dock nav landmark */
    mobileDockLabel: string;
    /** Accessible name for the desktop Tauri window title bar (logo + back / forward). */
    titlebarLabel: string;
    /** Accessible name for the title-bar back (history) button. */
    titlebarBack: string;
    /** Accessible name for the title-bar forward (history) button. */
    titlebarForward: string;
    /** Accessible name for the title-bar Home link (the Entei logo). */
    titlebarHome: string;
  };
  /** Immersion Tools drawer (MODULE_ARCHITECTURE.md §4.2). */
  toolsDrawer: {
    title: string;
    description: string;
    close: string;
    videoTitle: string;
    videoDescription: string;
    audioTitle: string;
    audioDescription: string;
    modulesTitle: string;
    modulesDescription: string;
  };
  /** Modules management page (MODULE_ARCHITECTURE.md §5). */
  modulesPage: {
    title: string;
    description: string;
    /** Mobile TopBar back control on /modules/ ("Kembali"). */
    back: string;
    enabled: string;
    disabled: string;
    builtIn: string;
    categorySource: string;
    categoryDictionary: string;
    importLabel: string;
    importHint: string;
    ytdlpName: string;
    ytdlpDescription: string;
    torrentName: string;
    torrentDescription: string;
    yomitanName: string;
    yomitanDescription: string;
    jimakuName: string;
    jimakuDescription: string;
    nadeshikoName: string;
    nadeshikoDescription: string;
    /** Shown on a module page whose manifest carries no `settingsSchema`. */
    noSettings: string;
  };
  /**
   * Chrome of the generic descriptor-tree settings renderer (a module's
   * `settingsSchema`) — nothing else.
   *
   * The rows themselves are the module's own literal English text (its manifest),
   * and a platform layout's own strings are the app's English tables
   * (`components/settings/module-copy`): that surface reproduces the upstream
   * tool's UI, whose labels are English in every Entei locale.
   */
  yomitanSettings: {
    /** Shown instead of a control the host cannot edit generically. */
    notEditable: string;
    /** Accessible name prefix for a section collapse toggle. */
    toggleSection: string;
  };
  /** Dedicated /settings/ page (sidebar nav + drill-down). */
  settingsPage: {
    /** Page <title> and header. */
    title: string;
    /** Mobile drill-down back-to-menu control. */
    back: string;
    /** Mobile drill-down: a group with children (Module) announces "opens submenu". */
    opensSubmenu: string;
    /** Sidebar group + content headings. */
    general: string;
    appearance: string;
    module: string;
    /** Dedicated Anki nav item (sidebar, between Appearance and Modules). */
    anki: string;
    /** Module sub-items (sidebar children + mobile submenu rows). */
    yomitan: string;
    jimaku: string;
    nadeshiko: string;
  };
  /** /settings/ Anki page — “Anki Connection” card (AnkiConnect server). */
  ankiConnection: {
    /** Card heading title (Lucide RadioTower). */
    title: string;
    /** Row 1 — AnkiConnect server URL. */
    serverLabel: string;
    serverPlaceholder: string;
    /** Dynamic connection-status line under the URL label. */
    statusLabel: string;
    statusConnected: string;
    statusDisconnected: string;
    /** Accessible label prefix for the live status region. */
    connectionStatusLabel: string;
    /** Row 2 — API key (password-masked). */
    apiKeyLabel: string;
    apiKeyDescription: string;
    apiKeyPlaceholder: string;
    /** Row 4 — force Anki sync when adding a card. */
    forceSyncLabel: string;
    forceSyncDescription: string;
  };
  /** /settings/ Anki page — “Card Managements” card (duplicate checks + templates). */
  ankiCardManagements: {
    /** Card heading title (Lucide Layers). */
    title: string;
    checkDuplicatesLabel: string;
    checkDuplicatesDescription: string;
    checkAllModelsLabel: string;
    checkAllModelsDescription: string;
    duplicateScopeLabel: string;
    duplicateScopeDescription: string;
    duplicateBehaviorLabel: string;
    suspendNewCardsLabel: string;
    suspendNewCardsDescription: string;
    openNoteViewerLabel: string;
    openNoteViewerDescription: string;
    templatesHeading: string;
    templatesDescription: string;
    resetTemplatesLabel: string;
  };
  /** /settings/ Anki page — “Miscellaneous Configuration” card (Yomitan bridge). */
  ankiMiscellaneous: {
    title: string;
    yomitanModuleControlLabel: string;
    yomitanModuleControlDescription: string;
  };
  /** /settings/ Anki page — “Anki Field Profiles & Formats” card (deck profiles). */
  ankiFieldProfiles: {
    /** Card heading title (Lucide FileStack). */
    title: string;
    screenshotFormatLabel: string;
    screenshotFormatDescription: string;
    screenshotFormatPng: string;
    screenshotFormatJpeg: string;
    profilesLabel: string;
    profilesDescription: string;
    addProfileLabel: string;
    nameFieldLabel: string;
    buttonFieldLabel: string;
    deckFieldLabel: string;
    noteTypeFieldLabel: string;
    fieldColumnHeader: string;
    valueColumnHeader: string;
    removeProfileLabel: string;
    iconBigCircle: string;
    iconSmallCircle: string;
    iconBigSquare: string;
    iconBigDiamond: string;
  };
  /** /settings/ Anki page — “Denchou NoteType Installer” card (`.apkg` install). */
  ankiDenChouInstaller: {
    /** Card heading title (Lucide BookPlus). */
    title: string;
    label: string;
    description: string;
    buttonLabel: string;
    installingLabel: string;
    /** Desktop: AnkiConnect imported the package (install is complete). */
    successToast: string;
    /** Android: the package was handed to AnkiDroid's import screen. */
    handoffToast: string;
  };
  language: {
    selectLabel: string;
    /** Label for the desktop Language Combobox trigger */
    comboboxLabel: string;
  };
  freenetShare: {
    title: string;
    sizeLabel: string;
    sizeDescription: string;
    statusTitle: string;
    statusOnline: string;
    statusOffline: string;
    statusPeers: string;
    statusPending: string;
    statusLastPublish: string;
    statusNever: string;
    statusFailed: string;
  };
  playerPage: {
    title: string;
    lead: string;
    backToHome: string;
  };
  notFound: {
    title: string;
    lead: string;
    backToHome: string;
  };
  audioPlayer: {
    eyebrow: string;
    openFile: string;
    youtube: string;
    fileInput: string;
    subtitle: string;
    cover: string;
    coverPanel: string;
    subtitlePanel: string;
    openSubtitleFile: string;
    subtitleFileInput: string;
    play: string;
    pause: string;
    seek: string;
    skipBack10: string;
    skipBack30: string;
    skipForward10: string;
    skipForward30: string;
    playbackSpeed: string;
    unsupportedFile: string;
    playbackError: string;
    audioElement: string;
    defaultTitle: string;
    noTrack: string;
    acceptedFormats: string;
    displayMode: string;
  };
  profile: {
    title: string;
    localOnlyBadge: string;
    tabsLabel: string;
    immersionStats: string;
    contentHistory: string;
    nameLabel: string;
    usernameLabel: string;
    usernameHelp: string;
    usernameReadonlyHelp: string;
    usernameErrorEmpty: string;
    usernameErrorInvalid: string;
    usernameErrorTaken: string;
    usernameErrorRenameFailed: string;
    saveProfile: string;
    closeEdit: string;
    editProfileShort: string;
    bioLabel: string;
    bioCount: (count: number) => string;
    changeAvatar: string;
    avatarAlt: string;
    avatarUploadTooLarge: string;
    avatarUploadError: string;
    /**
     * The chosen image could not be re-encoded into the 64 KiB budget the
     * Freenet profile contract allows, so the profile is published without a
     * picture (the LOCAL avatar is still saved, docs §10.7 ③).
     */
    avatarShareFailed: string;
    contentHistoryEmptyTitle: string;
    contentHistoryEmptyDesc: string;
    contentHistoryLoading: string;
    contentHistoryLocalSection: string;
    contentHistoryYouTubeSection: string;
    contentHistoryListeningSection: string;
    contentHistoryLoadMore: string;
    contentHistorySectionEmpty: string;
    contentHistoryEpisode: (episode: number | null) => string;
    contentHistoryWatchedAt: (date: string) => string;
    watchSessionsTitle: string;
    watchSessionsSummary: (count: number, duration: string) => string;
    watchSessionsLoading: string;
    watchSessionsEmpty: string;
    watchSessionDate: (date: string) => string;
    watchSessionDuration: (duration: string) => string;
    watchSessionEpisode: (episode: number | null) => string;
    watchSessionSentences: string;
    watchSessionSentencesEmpty: string;
    watchSessionClose: string;
    watchDuration: (hours: number, minutes: number, seconds: number) => string;
  };
  trackerDashboard: {
    title: string;
    subtitle: string;
    localOnlyBadge: string;
    todayLabel: string;
    todayDate: (date: string) => string;
    foregroundWatch: string;
    mediaProgress: string;
    subtitleExposure: string;
    condensedSkipped: string;
    fastForwardWall: string;
    fastForwardMedia: string;
    mediaLabel: string;
    mediaEmpty: string;
    learningSetLabel: string;
    momentsLabel: string;
    momentsEmpty: string;
    bucketPasses: string;
    bucketPauses: string;
    bucketSeeks: string;
    bucketMines: string;
    archiveLabel: string;
    archiveEmpty: string;
    // Loading / unavailable / empty states
    loadingAriaBusy: string;
    unavailableTitle: string;
    unavailableDesc: string;
    unavailableIconLabel: string;
    emptyTitle: string;
    emptyDesc: string;
    emptyIconLabel: string;
    // Table headers / labels
    mediaColumnFile: string;
    mediaColumnFirstSeen: string;
    mediaColumnLastSeen: string;
    mediaColumnWatchTime: string;
    mediaColumnProgress: string;
    mediaColumnSubtitleExp: string;
    momentsColumnBucket: string;
    momentsColumnWatch: string;
    momentsColumnPasses: string;
    momentsColumnPauses: string;
    momentsColumnSeeks: string;
    momentsColumnMines: string;
    archiveColumnFile: string;
    archiveColumnRange: string;
    archiveColumnSentence: string;
    archiveColumnDate: string;
    // Units / formatting
    unitMs: string;
    unitSec: string;
    // Accessibility
    todaySectionLabel: string;
    mediaSectionLabel: string;
    momentsSectionLabel: string;
    archiveSectionLabel: string;
    // Tracker switch + mining history (migrated from RightPanel history tab)
    controlsHeading: string;
    historyHeading: string;
    historyEmpty: string;
    historyUnavailable: string;
    historySentence: string;
    historyRange: string;
  };
  nadeshiko: {
    /** Settings page nav label for Nadeshiko (settingsPage.nadeshiko). */
    settingsTabLabel: string;
    heading: string;
    description: string;
    apiKeyLabel: string;
    apiKeyPlaceholder: string;
    apiKeyClear: string;
    apiKeyShow: string;
    apiKeyHide: string;
  };
  timeline: {
    /** Screen-reader heading for the Home timeline section. */
    heading: string;
    composerPlaceholder: string;
    composerSubmit: string;
    composerSubmitAriaLabel: string;
    avatarAlt: string;
    actionComment: string;
    actionLike: string;
    actionUnlike: string;
    actionShare: string;
    shareCopied: string;
    shareFailed: string;
    /** Pull-to-refresh hint shown while the user drags the feed down. */
    pullToRefresh: string;
    /** Shown while the pull gesture triggered a refresh. */
    refreshing: string;
    /** Terminal label once every post has been loaded. */
    endOfFeed: string;
    /** Visually hidden status text announced while the skeleton is shown. */
    loading: string;
    /** Desktop pill label; `{count}` is replaced with the number of new posts. */
    showNewPosts: string;
    /** Post detail view: back to the feed. */
    back: string;
    /** Accessible name for the back control. */
    backAriaLabel: string;
    /** Detail view header title. */
    postTitle: string;
    /** Reply composer placeholder / accessible label. */
    replyPlaceholder: string;
    replySubmit: string;
    replySubmitAriaLabel: string;
    /** Shown when a post has no replies yet. */
    noComments: string;
    /** Composer comment opt-in toggle, ON label (comments will be open). */
    commentsOptInOn: string;
    /** Composer comment opt-in toggle, OFF label (default state). */
    commentsOptInOff: string;
    /** Detail view notice when the post is closed for new comments. */
    commentsClosedNotice: string;
    /** Accessible name for the post overflow menu trigger (owner only). */
    postOptionsAriaLabel: string;
    /** Accessible name for the reply overflow menu trigger (owner only). */
    commentOptionsAriaLabel: string;
    /** Destructive overflow-menu item: delete the post or reply. */
    deleteAction: string;
    /** Toast copy when a delete publish fails and the row is restored. */
    deleteFailed: string;
    /** Shown when the first timeline read failed (offline / unreadable store). */
    loadFailed: string;
    /** Retry control for a failed timeline read. */
    retry: string;
    /** Load posts older than the default read window. */
    loadOlderPosts: string;
  };
  onboarding: {
    /** "ENTEI" wordmark credit line under the logo. */
    brandCredit: string;
    discordSignIn: string;
    /** Pill label while the native OAuth flow waits for the browser. */
    discordSignInWaiting: string;
    /** Pill replacement copy while the Discord-keyed identity backup probe runs (fresh device). */
    accountProcessing: string;
    discordTerms: string;
    avatarPlaceholderAlt: string;
    nicknameLabel: string;
    usernameLabel: string;
    passwordLabel: string;
    /** Accessible name / tooltip for the password visibility toggle (shown = type=text). */
    passwordHide: string;
    /** Accessible name / tooltip for the password visibility toggle (hidden = type=password). */
    passwordShow: string;
    /** Submit button on the account / restore steps ("Lanjutkan"). */
    continueLabel: string;
    /** Field label swapped in red when the nickname is empty (new account). */
    nicknameRequired: string;
    /** Field label swapped in red when the password is too short. */
    passwordTooShort: string;
    /** Field label swapped in red when the password is empty (restore step). */
    passwordEmpty: string;
    passwordWrong: string;
    /** Field label swapped in red when the username is already taken. */
    usernameTaken: string;
    /** Toast copy when the native Discord sign-in fails (never a mock fallback). */
    discordAuthFailed: string;
    /** Toast copy when the native Freenet identity creation fails. */
    identityCreateFailed: string;
    /** Toast copy when unlocking the native Freenet identity fails. */
    identityUnlockFailed: string;
    /** Toast copy when the account profile could not be mirrored after unlock/restore. */
    profileSyncFailed: string;
    /** Fresh-device backup probe failed (offline/timeout): message on the retry step. */
    backupCheckFailed: string;
    /** Primary action on the backup-failed step (re-run the probe). */
    backupRetry: string;
    /** In-flight label while the backup probe is retried. */
    backupRetrying: string;
    /** Secondary action on the backup-failed step (open the new-account form). */
    backupContinueWithout: string;
    /** Warning shown with continue-without-backup: a remote account will not be restorable. */
    backupContinueWarning: string;
    /** Toast when an existing identity is bound to a different Discord account. */
    discordAccountMismatch: string;
    /** Error when a local identity already exists (create / cloud-restore conflict). */
    identityExistsError: string;
    /** Cloud-restore could not verify/fetch the backup (network / missing / owner changed). */
    restoreNetworkFailed: string;
    /** Android cold-start OAuth callback arrived without an active session. */
    signInInterrupted: string;
    /** Yomitan dictionary autodownload — confirmation heading. */
    dictionaryConfirmTitle: string;
    dictionaryConfirmYes: string;
    dictionaryConfirmSkip: string;
    /** Yomitan dictionary autodownload — running heading. */
    dictionarySetupTitle: string;
    /** Yomitan dictionary autodownload — success heading. */
    dictionarySetupDoneTitle: string;
    /** Yomitan dictionary autodownload — failure heading (Lanjutkan still exits). */
    dictionarySetupFailedTitle: string;
    /** Yomitan dictionary autodownload — progress phase labels. */
    dictionaryPhaseDownloading: string;
    dictionaryPhaseExtracting: string;
    dictionaryPhaseImporting: string;
    dictionaryPhaseDone: string;
  };
}
