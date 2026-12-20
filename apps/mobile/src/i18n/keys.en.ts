import type { Widen } from "@dougbot/i18n/widen";

/** The app's own strings in English, the source: every other language follows this shape. */
export const mobileEn = {
  compactChats: "Chats",
  common: {
    back: "Back",
    cancel: "Cancel",
    close: "Close",
    continue: "Continue",
    done: "Done",
    retry: "Try again",
    /** Opens this app's page in the phone's Settings, where a permission it was refused is given. */
    openSettings: "Open Settings",
    loading: "Loading",
    or: "or",
  },
  fold: {
    failed: "Could not refresh",
    loading: "Checking…",
    empty: "Nothing waiting for you",
    one: "1 pending item",
    many: "{{total}} pending items",
    resume: "Open your phone to continue.",
    refresh: "Refresh",
    layout: "Tabletop mode",
    auto: "Automatic",
    table: "Turn on manually",
    single: "Turn off",
    openDoug: "Open Doug in tabletop mode",
    space: "Not enough room for tabletop. Open the conversation full screen in portrait.",
    pending: "Pending",
    missions: "Missions",
    pendingHint: "Open your phone to see pending items.",
    missionsHint: "Open your phone to see missions.",
    missionCount: "Missions waiting for you",
    reply: "Reply",
    chats: "Conversations",
  },
  auth: {
    demo: {
      welcome: "How would you like to start?",
      try: "Meet Doug without signing in",
      example: "Demo with fictional data",
      intro: "Hi, I’m Doug!",
      prompt: "What would you like me to do with this note?",
      meeting: "Meeting with Lia",
      note: "Bia will send the quote for the window display today. If Lia approves by Friday, Caio can install it on Monday.",
      askTasks: "Make a checklist",
      askDraft: "Draft a message to Lia",
      tasks: "Who’s doing what",
      quote: "Bia sends the quote today.",
      approve: "Lia approves the quote by Friday.",
      install: "Once approved, Caio installs the display on Monday.",
      draft: "Draft for Lia",
      message:
        "Hi Lia! Bia will send you the quote for the window display today. Could you get back to us by Friday? With your approval, Caio can install it on Monday.",
      start: "How to get started with Doug",
      computer: "Start on your computer",
      download: "Open this address on your computer to install DougBot for free.",
      copy: "Copy installation link",
      copyFailed: "Couldn’t copy the link. Touch and hold the address to copy it.",
    },
    skyLabel: "Sky with agents",
    social: {
      failed: "Couldn't sign you in right now. Try again.",
      unfinished: "Sign-in didn't finish. Try again or use your email.",
    },
    errors: {
      network: "No connection. Check the internet and try again.",
      generic: "Something went wrong. Try again.",
      /** On the e-mail step with no connection: the lookup tries again by itself, the e-mail stays. */
      offlineRetry: "No internet right now. I'll go on as soon as it's back.",
    },
    flow: {
      /** The first question, alone: the keyboard is open under it from the start. */
      email: "What's your e-mail?",
      emailLead: "To sign in or create your account.",
      /** New here: the name and the password on one screen. */
      signUp: "Nice to meet you. What does the team call you?",
    },
    server: {
      line: "Server: {{host}} ·",
      change: "Change",
      /** The question is the title; the keyboard's return key ("go") is the action. */
      title: "Where is your DougBot?",
      subtitle: "Enter just the name before .mydoug.app or the full server address.",
      label: "Server address",
      placeholder: "my-studio.mydoug.app",
      use: "Use this server",
      checking: "Checking…",
      scan: "Scan QR code",
      backTo: "Back to {{host}}",
      /** The sign-in's quiet line ends in "Change", which offers the server or the language in the system's list. */
      footChange: "Change",
      footChoose: "Server and language",
      footServer: "Another server",
      footLanguage: "Language",
      /** The quiet line under the sign-in: where it goes (the Cloud or a server), and the way to another. */
      footCloud: "Signing in to DougBot Cloud",
      footOn: "Signing in on {{host}}",
      footSwitch: "Change",
      now: "Now on {{host}}",
      invalid: "Check the address, something like studio.mydoug.app.",
      unreachable: "We can't reach {{host}}. Check the address and your connection, and try again.",
      unreachableTailscale:
        "We can't reach {{host}}. It's on Tailscale: open the Tailscale app, connect and try again. Connected already? The computer it runs on may be asleep, or its app closed.",
      certificate: "The certificate of {{host}} isn't valid. Talk to whoever runs the server.",
      notDougBot: "{{host}} isn't a DougBot server. Check the address.",
      /** A plain http address, typed or in a QR code: the app takes https only. */
      needsHttps:
        "{{host}} has no HTTPS, and the phone app needs it. Run the installer on the server again and choose Tailscale or a domain.",
      serverTooOld: "{{host}} needs an update to work with this app.",
      appTooOld: "Update the DougBot app to use {{host}}.",
      down: {
        line: "{{host}} didn't answer.",
        text: "It may be down or outside your network. The app opens on its own once it's back.",
        tryNow: "Try now",
        /** Beside Sign out on the waiting splash: fix the address without leaving the account. */
        switchServer: "Change server",
        /** Beside the wick burning down to the next automatic try. */
        retryIn_one: "tries again in {{count}} s",
        retryIn_other: "tries again in {{count}} s",
      },
    },
    connect: {
      title: "Connect to this server?",
      titleSignIn: "Sign in with the computer's account?",
      on: "Server: {{host}}",
      leave: "The code signs in to this server again: if it's another account's, it takes the place of the one here.",
      confirm: "Connect",
      notNow: "Not now",
      checking: "Checking the server…",
      notALink: "This link isn't from a DougBot server.",
      tokenFailed: "The code expired or was already used. Sign in with your email, or show a new code on the computer.",
      tokenFailedStill:
        "The code expired or was already used. You're still signed in. Show a new code on the computer.",
      signInSlow:
        "Signing in is taking longer than it should. Sign in with your email, or show a new code on the computer.",
    },
    scan: {
      hint: "Point at the QR code on the computer",
      /** Under the camera: the address, for whoever has no code to scan. */
      typeAddress: "Type the address",
      notOurs: "This QR code isn't from a DougBot server.",
      cameraTitle: "Use the camera",
      cameraText: "It's only used to read the QR code.",
      allow: "Allow camera",
      settings: "Open Settings",
    },
    /** Entrar's first screen: the computer's QR code brings the right server and the account. */
    qr: {
      title: "Using DougBot on a computer?",
      scan: "Scan QR code",
      /** `settings` and `pair`: the names the website shows (Settings, Open on your phone). */
      where: "On the computer: your photo › {{settings}} › {{pair}}",
      email: "Sign in with email",
    },
    /** The first question on a new phone, before the QR code and the e-mail (asked once). */
    where: {
      title: "Hi. Where is your DougBot?",
      lead: "You can change it later.",
      own: "My server",
      ownText: "Your company's, or one you installed.",
      tagline: "Where people and AI agents work together.",
      /** The first question's answers: one's own server, and DougBot Cloud, which only takes who was invited. */
      ownContinue: "Continue on {{host}}",
      ownOther: "Another server",
      cloud: "DougBot Cloud",
      cloudText: "Invitation only.",
      cloudSignIn: "Sign in to DougBot Cloud",
      neither: "Have neither?",
      /** Under the Cloud's button on the first question: who it is for. */
      cloudFor: "For people invited there, and companies the DougBot team set up.",
      cloudOnly:
        "If your company wasn't set up by the DougBot team and you weren't invited, your email won't work here.",
      findQr: "Where's the QR code?",
    },
  },
  org: {
    noneTitle: "You're not in a workspace yet",
    noneSubtitle: "Ask someone on your team for an invitation, or run DougBot on a server of your own.",
    openSite: "Open the website",
    signOut: "Sign out",
  },
  account: {
    deleteFailed: "Couldn't delete your account right now. Try again.",
    deleted: "Your account goes for good on {{date}}. Sign in before then to restore it.",
    signedOut: "You signed out.",
  },
  theme: {
    system: "System",
    light: "Light",
    dark: "Dark",
  },
  push: {
    channel: "Alerts",
    channelDescription: "What's waiting for you, mentions and conversations.",
    /** One event line in the conversation, after an agent said it will take a while. */
    offer: {
      line: "Want to know when {{name}} is done?",
      action: "Notify me",
    },
    ask: {
      title: "Know when an agent needs you",
      text: "They work while you do something else. We'll tell you when they need your ok, finish what you asked or call you.",
      on: "Turn on notifications",
      later: "Not now",
      done: "Notifications on",
      failed: "Couldn't turn on notifications on this phone.",
      someone: "An agent",
      examples: "Examples of notifications",
      now: "now",
      minutes: "{{n}} min",
      approval: { title: "{{name}} needs your ok", body: "Can I go ahead with what you asked?" },
      finished: { title: "{{name}} is done", body: "What you asked for is ready." },
      mention: { title: "{{name}} called you", body: "Can you take a look when you have a minute?" },
    },
  },
  a11y: {
    agent: "{{name}}, agent",
    agentWorking: "{{name}}, agent, working",
    agentPlain: "Agent",
    person: "{{name}}",
    loading: "Loading",
    grabber: "Drag down to close",
    closeSheet: "Close",
    send: "Send",
    attach: "Attach and more",
    hold: "Hold to confirm",
    clearSearch: "Clear search",
  },
  composer: {
    placeholder: "Write a message",
    join: "Add to the task in progress",
    now: "Stop and send",
    choice: "How to send while the agent works",
    /** Under the field while an agent works here, until the person has held the send button once. */
    holdToStop: "Hold to stop and send",
  },
  search: {
    placeholder: "Search",
  },
  picker: {
    /** A picker's search found none of its options. */
    none: "Nothing matches “{{text}}”.",
  },
  appLock: {
    title: "App lock",
    biometric: {
      faceId: "Face ID",
      touchId: "Touch ID",
      face: "Face unlock",
      fingerprint: "Fingerprint",
      biometrics: "Biometrics",
      devicePasscode: "Device passcode",
    },
    timeout: {
      immediate: "Immediately",
      "1m": "After 1 minute",
      "5m": "After 5 minutes",
      "15m": "After 15 minutes",
      "1h": "After 1 hour",
    },
    prompt: {
      unlock: "Unlock DougBot with {{method}}",
      enable: "Confirm {{method}} to turn on app lock",
      disable: "Confirm your identity to turn off app lock",
    },
    lock: {
      title: "DougBot is locked",
      enterPin: "Enter your 6-digit PIN to continue.",
      useBiometric: "Unlock with {{method}} to continue.",
      unlockWith: "Unlock with {{method}}",
      biometricFailed: "Authentication didn't succeed. Try again.",
      biometricLockout: "Too many biometric attempts. Use your PIN or device passcode.",
      biometricUnavailable: "Biometrics aren't available on this device right now.",
      forgotAction: "Forgot PIN? Sign out",
      signOutTitle: "Sign out to reset lock?",
      signOutText: "This signs you out of all accounts on this phone and turns off app lock.",
    },
    pin: {
      enteredCount: "{{entered}} of {{total}} digits entered",
      backspace: "Delete digit",
      wrong: "Wrong PIN. Try again.",
      mismatch: "PINs didn't match. Try again.",
      lockedOut: "Too many wrong attempts. Try again in {{seconds}} s.",
      createTitle: "Create a 6-digit PIN",
      createSub: "Stored securely on this phone only.",
      enterCurrent: "Enter your current PIN",
      enterCurrentSub: "Confirm your PIN to continue.",
      enterNew: "Enter a new 6-digit PIN",
      confirmNew: "Confirm your PIN",
      confirmNewSub: "Enter the same 6 digits again.",
      switchSub: "Set a PIN before turning off biometrics.",
    },
    settings: {
      enable: "Lock DougBot",
      enableHint: "Protects this app locally on this phone. Works on both cloud and self-hosted servers.",
      methodSection: "Unlock method",
      setPin: "Set app PIN",
      changePin: "Change app PIN",
      removePin: "Remove app PIN",
      methodHintWithPin: "Your 6-digit PIN is hashed and stored only in this phone's secure keystore.",
      methodHintDeviceFallback: "Uses your device's passcode if biometrics fail.",
      autoLockSection: "Auto-lock",
      autoLock: "Lock automatically",
      autoLockHint: "How long after leaving the app before it locks again.",
      privacySection: "Privacy",
      privacyScreen: "Hide content in app switcher",
      privacyScreenHint: "Blurs or hides DougBot in recent apps and prevents screenshots on Android.",
      lockNow: "Lock app now",
    },
    toast: {
      enabled: "App lock turned on",
      disabled: "App lock turned off",
      pinSaved: "App PIN saved",
      pinRemoved: "App PIN removed",
    },
  },
};

/** Every language of these strings has this shape (English is the source). */
export type MobileTranslations = Widen<typeof mobileEn>;
