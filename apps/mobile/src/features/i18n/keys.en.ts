import type { DeepMerge } from "@dougbot/i18n/tree";
import type { FeatureKeysEnRest } from "./keys.en.rest";
import { homeEn } from "./vidro/home";
import { shellEn } from "./vidro/shell";

/**
 * Cold-start mobile feature strings (en) needed before Frame-0 (splash, shell, chats list, empty states,
 * and first chat entry). Remaining screen namespaces live in `keys.en.rest.ts` and load lazily.
 */
export const featureKeysEnBoot = {
  app: {
    failed: "That didn't work. Try again.",
    send: "Send",
  },
  categories: {
    title: "Categories",
    where: "Where #{{channel}} shows",
    whereHelp: "Changes for everyone. Who takes part in the group stays the same.",
    create: "Create",
    endOfList: "Goes to the end of the list for everyone.",
    channelCount_one: "{{count}} group",
    channelCount_other: "{{count}} groups",
    none: "No categories yet.",
    manageHelp: "Tap a category to rename it, move it or delete it.",
    manageHint: "Order, names and delete",
    deleteTitle: "Delete {{name}}?",
    order: "Place in the list",
    up: "Move up",
    down: "Move down",
    position: "{{at}} of {{count}}.",
    channelPosition: "{{at}} of {{count}}.",
    itsChannels: "Groups",
    seeAll: "See all",
  },
  /** The right hand's sector buttons above the composer (docs/adr/doug-0020-doug-sector-cards.md). */
  sectorPills: {
    label: "Shortcuts",
    failed: "That card didn't come. Try again.",
  },
  time: {
    today: "Today",
    yesterday: "Yesterday",
    justNow: "now",
    minutesAgo_one: "{{count}} min ago",
    minutesAgo_other: "{{count}} min ago",
    hoursAgo_one: "{{count}}h ago",
    hoursAgo_other: "{{count}}h ago",
    daysAgo_one: "{{count}} day ago",
    daysAgo_other: "{{count}} days ago",
    /** The time at a list row's right: one short figure, no "ago" ("4 min", "2 h", "3 d"). */
    short: {
      now: "now",
      minutes: "{{count}} min",
      hours: "{{count}} h",
      days: "{{count}} d",
    },
  },
  tabs: {
    chats: "Chats",
    threads: "Threads",
    agents: "Agents",
    activity: "Activity",
    search: "Search",
    withCount: "{{label}}, {{count}}",
  },
  home: {
    greeting: {
      morning: "Good morning, {{name}}",
      afternoon: "Good afternoon, {{name}}",
      evening: "Good evening, {{name}}",
    },
    hello: {
      morning: "Good morning",
      afternoon: "Good afternoon",
      evening: "Good evening",
    },
    waiting: "Waiting for you",
    workingNow: "Working now",
    missionTitle: "Mission {{title}}",
    directChat: "Direct chat",
  },
  chats: {
    title: "Chats",
    serverError: {
      offline: "No internet on your phone.",
      answered: "{{host}} answered, but your chats didn't load. Try again in a moment.",
      text: "It may be down or outside your network. Your chats show up on their own when it's back.",
      kept: "Showing what was already in the app.",
    },
    section: {
      agents: "Agents",
      channels: "Groups",
      people: "People",
    },
    /** Chats' closed "Today": a widget's count in a few words ("4 decisions · 1 change"). */
    today: {
      decisions_one: "{{count}} decision",
      decisions_other: "{{count}} decisions",
      changes_one: "{{count}} change",
      changes_other: "{{count}} changes",
      working_one: "{{count}} working",
      working_other: "{{count}} working",
    },
    /** At an agent's row's right on Chats when all is well: it watches over something of its own. */
    ok: "OK",
    /** Why an agent stopped: its tag on Chats, in place of its last line. */
    paused: {
      limit: "Paused · AI limit",
      provider: "Paused · AI down",
      budget: "Paused · monthly budget",
      /** {{computer}}: the computer's name ("MacBook Air"). */
      computer: "Paused · {{computer}} off",
    },
    seeAll: {
      agents: "See all agents",
      channels: "See all groups",
      people: "See all people",
    },
    wait: {
      verb: {
        approval: "needs your ok",
        question: "has a question",
        mission: "wants your review",
      },
      line: "{{name}} {{verb}}",
      chip: {
        approval: "Approve",
        question: "Question",
        mission: "Mission",
      },
      review: "Review",
      more_one: "and {{count}} more waiting on you",
      more_other: "and {{count}} more waiting on you",
      open: "See what waits on you",
    },
    thread: "Thread",
    missionState: {
      working: "working…",
      waiting: "Waiting on you",
      paused: "Paused",
      done: "Done",
      canceled: "Canceled",
      active: "In progress",
      proposed: "Proposed",
    },
    sayHi: "Say hi to {{name}}.",
    channelEmpty: "No messages yet. Start the conversation.",
    closed: "Closed",
    working: "working…",
    missionProgress: "{{done}} of {{total}} items",
    missionIn: "Mission in {{where}}",
    missionWith: "Mission with {{who}}",
    mission: "Mission",
    unreadLabel_one: "{{count}} unread",
    unreadLabel_other: "{{count}} unread",
    newChannel: "New group",
    newChannelHint: "For a team or a topic",
    channelPlaceholder: "Group name, e.g. marketing",
    createChannel: "Create group",
    /** A personal workspace's channels are its group conversations (ADR 0159). */
    newChannelHintPersonal: "For one subject, with several agents",
    channelPlaceholderPersonal: "Name, e.g. travel",
    createChannelPersonal: "Create group conversation",
    waitIn: "in {{where}}",
    workingNowLine_one: "{{count}} agent working now",
    workingNowLine_other: "{{count}} agents working now",
    nobodyWorking: "No agent working right now",
    /** The greeting's line when one agent works: its name. */
    workingOne: "{{name}} is working",
    /** A conversation's row swiped left: the pane beside Pin, short so the word fits the pane. */
    swipe: { mute: "Mute", unmute: "Unmute" },
    /** A pinned row held on Todas: one place up or down among the pinned (the web's strip of faces, moved by hand). */
    pins: { moveUp: "Move up", moveDown: "Move down" },
    /** Conversas' one line back to the right hand's first-run checklist (ADR 0155 §6). */
    firstRunLine: "{{name}} is setting up the team · {{done}} of {{total}}",
    /** The same line in a personal workspace (ADR 0159): one person's agents, no team. */
    firstRunLinePersonal: "{{name}} is setting up your agents · {{done}} of {{total}}",
    first: {
      title: "Start with your first agent",
      subtitle: "Give it a name and say what it does. It shows up here, as a chat.",
      examples: "Examples of what it can do",
      example: {
        support: {
          title: "Answer customers",
          hint: "Answers questions and calls you when it's urgent",
          what: "Answer customers' questions and call me when something is urgent",
        },
        reports: {
          title: "Write reports",
          hint: "Gathers the numbers and hands you a document",
          what: "Gather the week's numbers and hand me a report",
        },
        weekly: {
          title: "Do something every week",
          hint: "Ask in the chat: “every Monday, send me…”",
          what: "Every Monday morning, send me a summary of what happened that week",
        },
      },
    },
  },
  /** Recording a voice message in the composer (the shared `voice.*` strings hold the rest). */
  /** The line over the tab bar that goes with you while an agent does long work or waits on you. */
  along: {
    agent: "An agent",
    waits: "{{name}} · waiting for you",
    on: "{{name}} · {{what}}",
    working: "{{name}} is working",
    more: "+{{count}}",
  },
  chat: {
    someone: "Someone",
    messageTo: "Message {{name}}",
    messageIn: "Message {{channel}}",
    /** The composer's placeholder when the header already says who the conversation is with. */
    messagePlain: "Message",
    reply: "Reply",
    people_one: "{{count}} person",
    people_other: "{{count}} people",
    agentsHere_one: "{{count}} agent",
    agentsHere_other: "{{count}} agents",
    threadIn: "Thread in #{{channel}}",
    closedThreadIn: "Closed thread in #{{channel}}",
    missionIn: "Mission in #{{channel}}",
    threadWith: "Thread with {{name}}",
    closedThreadWith: "Closed thread with {{name}}",
    missionWith: "Mission with {{name}}",
    startedIn: "Started in #{{channel}}",
    startedWith: "Started in the conversation with {{name}}",
    replies_one: "{{count}} reply",
    replies_other: "{{count}} replies",
    repliesWord_one: "reply",
    repliesWord_other: "replies",
    thread: "Thread",
    closed: "closed",
    options: "Options",
    profile: "Profile",
    /** The "…" sheet's call tile. */
    call: "Call",
    /** Chat look: my bubble's color, the brand's green. */
    toneGreen: "In green",
    here_one: "{{count}} here",
    here_other: "{{count}} here",
    headerAgent: "{{who}}. Open the profile",
    headerChannel: "{{who}}. Options",
    switchHint: "Hold to switch conversations",
    edgePicker: "Agent picker",
    edgePickerHint: "Swipe up or down to open another agent's conversation",
    switchTitle: "Switch conversation",
    switchSearch: "Search conversations",
    switchAgents: "Agents",
    switchChannels: "Groups",
    switchPeople: "People",
    switchNone: "No conversation with that name.",
    switchWorking: "working",
    join: "Join the group",
    sending: "Sending…",
    toLatest: "Go to the latest messages",
    toLatestNew: "Go to the latest messages: {{text}}",
    /** Pulling a conversation past its end (`EndPull.tsx`): what letting go opens. */
    pullInfo: { agent: "Agent info", channel: "Group info" },
    stopAgent: "Stop {{name}}",
    offlineWait: "Goes out when the connection is back",
    steer: {
      waiting: "{{name}} reads it at the next pause",
      /** Sent to an agent waiting for its computer: it has no pause, it reads it once it gets the computer. */
      computer: "{{name}} reads it when it gets the computer",
      now: "{{name}} stopped to read it",
      delivered: "{{name}} got it",
      held: "{{name}} reads it after your decision",
      read: "{{name}} read it",
      resolved: "{{name}} closed the help request",
      well: "Read your note",
      wellNow: "Stopped to read your note",
    },
    stopped: {
      byYou: "Stopped here",
      by: "{{name}} stopped here",
      plain: "Stopped here",
      limit: "At the step limit",
      stuck: "Stopped because it got stuck",
      continue: "Continue",
      failed: "Couldn't continue. Try again.",
    },
    unseen: {
      count_one: "{{count}} new",
      count_other: "{{count}} new",
      working: "{{names}} writing",
      mentionsYou: "you were mentioned",
      divider: "New",
    },
    connection: {
      down: "No connection. What you send goes out on its own when it's back.",
      back: "Connected again",
    },
    longPressHint: "Hold to react and see more actions",
    file: "File",
    fileOpen: "Tap to open",
    fileDeleted: "File removed",
    fileFailed: "Couldn't open the file.",
    question: {
      fromF: "Question from {{name}}",
      fromM: "Question from {{name}}",
      own: "Answer in my own words",
      placeholder: "Your answer",
      answered: "{{name}} answered: {{answer}}",
      answeredByYou: "You answered: {{answer}}",
      taken: "This question was already answered or closed.",
      closed: "Closed without an answer.",
    },
    approvalPreview: "Request to approve",
    reactionLabel: "{{emoji}} {{count}}",
    agentReacted: "An agent reacted with {{emoji}}",
    reactWith: "React with {{emoji}}",
    replyInThread: "Reply in thread",
    openThread: "Open the thread",
    toMission: "Turn into a mission",
    copy: "Copy text",
    copied: "Copied",
    seeAgent: "See {{name}}",
    summaryMessage: "Sum up the chat for me: what happened while I was away?",
    noMission: "This chat has no mission.",
    missionDone: {
      pause: "Mission paused",
      resume: "Mission resumed",
      stop: "Mission stopped",
    },
    uploading: "Sending the file…",
    uploadFailed: "Couldn't send the file.",
    /** Under a message, once: two taps on any message send the thumbs up. */
    doubleTapHint: "Double tap = 👍",
    /** The emoji palette in a message's menu. */
    react: "React",
    attach: {
      /** The dashed tile after the pictures waiting above the field. */
      more: "Add another photo or file",
      remove: "Remove {{name}}",
      /** What a screen reader says of a picture waiting to be sent. */
      waiting: "{{name}}, waiting to be sent",
      /** While its upload runs. */
      sending: "{{name}}, sending",
      tooMany: "Up to {{count}} files per message.",
    },
    /** Swiping a message to the right. */
    swipeReply: "Swipe right to reply",
    // intentional: chat
    intent: {
      suggest: {
        merge: "Go ahead and merge",
        review: "Ask {{name}} to review first",
        seeChange: "Show me what changed",
        summarize: "Sum it up in 3 points",
        nextStep: "What's the next step?",
      },
      arrived: "{{name}} joined the team",
      meet: "Your first conversation with {{name}}",
      roleIntro: "{{role}} on your team. Ask in plain words.",
      /** In a personal workspace (ADR 0159): one person's agent, no team. */
      roleIntroPersonal: "{{role}}, here for you. Ask in plain words.",
      noIntro: "Ask for what you need, in plain words.",
      firstTitle: "To start",
      sendHint: "Tap to send",
      /** An agent's first message in a new conversation, drawn by the app: the greeting, then the three starts. */
      hello: "Hi, {{person}}! I'm {{name}}.",
      helloNoName: "Hi! I'm {{name}}.",
      helloRole: "{{role}} on the team.",
      helloRolePersonal: "{{role}}, here for you.",
      helloAsk: "Where do we start?",
      now: "now",
      /** The starts' short words on their buttons; a tap sends the whole request (`first.*`). */
      start: {
        support: {
          how: "What's urgent for you",
          task: "Reply about the deadline",
          routine: "Urgent things, every morning",
        },
        ops: {
          how: "How you spot an outage",
          task: "Check that all is up",
          routine: "The night, every morning",
        },
        qa: {
          how: "What you test first",
          task: "Test cases for sign-in",
          routine: "What broke, every week",
        },
        dev: {
          how: "What you do in our code",
          task: "Review the latest pull request",
          routine: "What changed, every Friday",
        },
        research: {
          how: "What you research best",
          task: "Compare three competitors",
          routine: "The market, every Monday",
        },
        writing: {
          how: "What you write best",
          task: "Improve a text of mine",
          routine: "Your week in writing",
        },
        product: {
          how: "How you set priorities",
          task: "What's late in the tasks",
          routine: "The plan, every Monday",
        },
        sales: {
          how: "How you find good leads",
          task: "An email about the product",
          routine: "New leads, every Monday",
        },
        general: {
          how: "What you can do for me",
          task: "Show me an example",
          routine: "Your week, every Monday",
        },
      },
      first: {
        support: {
          how: "How do you decide what's urgent?",
          task: "Write a reply for people asking about the deadline",
          routine: "Every morning, send me what came in that's urgent",
        },
        ops: {
          how: "How do you know when something goes down?",
          task: "Check that everything is up right now",
          routine: "Every morning, tell me how the night went",
        },
        qa: {
          how: "How do you decide what to test first?",
          task: "Write the test cases for sign-in",
          routine: "Every week, send me what broke",
        },
        dev: {
          how: "What can you do in our code?",
          task: "Review the latest open pull request",
          routine: "Every Friday, send me what changed in the code",
        },
        research: {
          how: "What kind of research do you do best?",
          task: "Research three competitors and compare their prices",
          routine: "Every Monday, send me what's new in the market",
        },
        writing: {
          how: "What kind of writing do you do best?",
          task: "Review a text of mine and tell me what to improve",
          routine: "Every Friday, tell me what you wrote this week",
        },
        product: {
          how: "How do you set priorities?",
          task: "List what's late in the tasks",
          routine: "Every Monday, send me the plan for the week",
        },
        sales: {
          how: "How do you find good leads?",
          task: "Write an email introducing the product",
          routine: "Every Monday, send me the new leads",
        },
        general: {
          how: "What can you do for me?",
          task: "Show me an example of what you do",
          routine: "Every Monday, tell me what you did this week",
        },
      },
    },
    // end intentional: chat
  },
  agent: {
    talk: "Chat",
    task: "Task",
    owner: "owner: {{name}}",
    now: "Now",
    freeHint: "Call it when you need",
    does: "What it does",
    canUse: "Can use",
    month: "This month",
    ofBudget: "of {{budget}} a month",
    ofMonthBudget: "of this month's budget",
    exhaustedF: "{{name}} used all of this month's budget.",
    exhaustedM: "{{name}} used all of this month's budget.",
    taskForF: "Task for {{name}}",
    taskForM: "Task for {{name}}",
    taskPlaceholder: "What needs to get done?",
    sendTask: "Send task",
    taskSent: "Task sent",
  },
  find: {
    title: "Search",
    short: "Search",
    recent: "Recent",
    placeholder: "Search chats, agents, messages",
    actions: "Actions",
    agents: "Agents",
    conversations: "Chats",
    messages: "Messages",
    files: "Files",
    filter: {
      all: "All",
    },
    nothing: "Nothing for “{{q}}”.",
    /** Over the recent conversations and the results: the filters in words, each starting its operator. */
    filters: "Filters",
    filterWord: {
      from: "From",
      in: "In",
      has: "With a file",
      date: "Date",
    },
    action: {
      newConversation: "New chat",
      newTask: "Ask for a task",
      newAgent: "Create agent",
    },
  },
  homeNow: {
    working_one: "{{count}} working",
    working_other: "{{count}} working",
    finished: {
      run: "finished “{{what}}”",
      mission: "finished the mission “{{what}}”",
      routine: "finished the recurring task “{{what}}”",
      plain: "finished a task",
    },
    rowWait: {
      approval: "waiting for you",
      question: "waits for your answer",
      mission: "waits for your review",
    },
    rowWaitLine: {
      approval: "Waiting for you",
      question: "Waits for your answer",
      mission: "Waits for your review",
    },
    doingLabel: "working: {{what}}",
    first: {
      subtitle: "It shows up here, as a chat.",
      create: "Create my first agent",
      examples: "Or start with one of these",
    },
  },
  activityNow: {
    /** Pendentes' sections: what needs a decision, then what agents are on now. */
    needsYou: "Needs you",
    running: "Working now",
    runningAll: "See all",
    steps: "{{done}} of {{total}}",
    kind: {
      approval: "Approve",
      question: "Question",
      browser: "Browser",
      secret: "Secret",
      join: "Members",
      limit: "Limit",
    },
    review: "Review",
    answer: "Reply",
    open: "Open",
    clear: {
      title: "Nothing waiting on you",
      text: "When an agent needs you, it shows up here first.",
    },
    next: {
      title: "Next: {{name}}",
      routineOf: "{{agent}}'s recurring task · {{when}}",
      routine: "Recurring task · {{when}}",
      today: "today at {{time}}",
      tomorrow: "tomorrow at {{time}}",
      later: "{{day}} at {{time}}",
    },
  },
  humanCheck: {
    title: "Quick check",
    blocked: "The check didn't load. Try another network.",
  },
  entering: {
    title: "Entering {{org}}…",
    titleNew: "Entering…",
    lead: "Your conversations are on their way.",
    /** Under the title when the team's agents stand on the horizon. */
    team: "The team is already there.",
  },
  splash: {
    slow: "Connecting…",
    offline: "No connection. Trying again.",
    /** The workspace switch's curtain (docs/adr/doug-0060-animations.md). */
    switching: "Switching workspace",
    opening: "Opening {{name}}",
  },
  crash: {
    title: "Something went wrong on this screen",
    subtitle: "The app hit an error showing this. Try again.",
    retry: "Try again",
  },
  notFound: {
    title: "We couldn't find that",
    subtitle: "The link may have changed or you can't see it.",
    home: "Go to chats",
  },
  status: {
    title: "Status",
    doing: "What you're doing",
    placeholder: "In a meeting, at lunch…",
    noEmoji: "No emoji",
    cleared: "Status cleared",
    bySelfUntil: "Written by {{name}} · {{when}}",
  },
  empty: {
    agents: {
      title: "Build your team of agents",
      text: "Each agent takes on a role and works with you right in the chat.",
      viewerTitle: "Your team of agents lives here",
      viewerText: "Whoever creates agents in this workspace adds the first one, and it shows up here.",
      /** A personal workspace's words (ADR 0159), for one person: `firstUseCopy`'s `…Personal` siblings. */
      titlePersonal: "Get help from your own agents",
      textPersonal: "Each agent takes care of one thing for you, right in the chat.",
      viewerTitlePersonal: "Your agents live here",
      viewerTextPersonal: "Whoever creates agents here adds the first one, and it shows up here.",
    },
    agentsForYou: {
      title: "Your agents show up here",
      text: "Whoever manages agents chooses which ones work with you.",
    },
    drive: {
      title: "Everything the team makes, in one place",
      text: "Reports, tables and files from agents and people stay here, easy to find.",
      viewerTitle: "Find what the team makes",
      viewerText: "What agents and people create in the chats shows up here.",
      titlePersonal: "Everything your agents make, in one place",
      textPersonal: "Reports, tables and files from your agents stay here, easy to find.",
      viewerTitlePersonal: "Find what your agents make",
      viewerTextPersonal: "What agents create in your chats shows up here.",
    },
    tasks: {
      title: "Hand work to the team",
      text: "Create a task for an agent or a person and follow it to the end.",
      viewerTitle: "Follow the team's work",
      viewerText: "Tasks show up here as soon as someone creates the first one.",
      titlePersonal: "Hand your to-dos to your agents",
      textPersonal: "Create a task for an agent and follow it to the end.",
      viewerTitlePersonal: "Follow your agents' work",
    },
    routines: {
      title: "Leave repeated work to your agents",
      text: "A recurring task runs on its own, on a schedule or when something happens.",
      viewerTitle: "See what runs on its own",
      viewerText: "Whoever manages recurring tasks or owns an agent creates them, and they show up here.",
    },
    wiki: {
      title: "Keep what the team needs to know",
      text: "People and agents read these pages, so everyone works from the same facts.",
      viewerTitle: "Look up what the team knows",
      viewerText: "Whoever edits the wiki writes the first page, and it shows up here.",
      titlePersonal: "Keep notes your agents can read",
      textPersonal: "Your agents read these pages, so they work from what you wrote.",
      viewerTitlePersonal: "Look up what's written here",
    },
    memory: {
      title: "Your agents learn as they work",
      text: "What they pick up in conversations stays here, so you can see what they know.",
      ask: "Let me tell you how we work here.",
      noneForAgent: "No memories from this agent.",
    },
    threads: {
      title: "Every topic in its own conversation",
      text: "Hold a message to reply in a thread or turn it into a mission.",
      action: "Go to Chats",
    },
    chats: {
      title: "Talk to your agents",
      text: "Ask for something in a chat and an agent gets to work.",
      action: "New chat",
    },
    channels: {
      title: "Bring people and agents together",
      text: "Each group gathers whoever takes care of one subject.",
      viewerTitle: "The team's groups live here",
      viewerText: "Whoever creates groups opens the first one, and it shows up here.",
      action: "Create group",
      titlePersonal: "Talk to several agents at once",
      textPersonal: "Each group conversation gathers the agents and people for one subject.",
      viewerTitlePersonal: "Group conversations live here",
      viewerTextPersonal: "Whoever creates group conversations opens the first one, and it shows up here.",
    },
    people: {
      title: "Work with your team here",
      text: "Invite people to talk to them and to your agents in one place.",
      viewerTitle: "Your team shows up here",
      viewerText: "Whoever invites people brings the rest of the team, and they show up here.",
      titlePersonal: "Bring your family or friends in",
      textPersonal: "Invite someone to talk to you and to your agents in one place.",
      viewerTitlePersonal: "Family and friends show up here",
      viewerTextPersonal: "When someone joins, they show up here.",
    },
    chat: {
      title: "It all starts with a message",
      text: "Write below and everyone here sees it.",
      viewerTitle: "Messages show up here",
      viewerText: "When someone writes, you read it here.",
    },
    /** About plans alone: a workspace's API key already thinks for the agents without one. */
    ai: {
      title: "Use the AI plan you already pay for",
      text: "Connect a plan and follow here how much each agent uses.",
    },
    vaultPersonal: {
      title: "Keep your logins safe here",
      text: "Save a login or a key and your agents use it when you ask.",
    },
    vaultTeam: {
      title: "Share logins without passing passwords around",
      text: "Save the logins and keys your agents use for the team.",
      viewerTitle: "The team's logins show up here",
      viewerText: "When someone shares a login or a key with you, it shows up here.",
      titlePersonal: "Keep shared logins in one place",
      textPersonal: "Save the logins and keys your agents use for everyone here.",
      viewerTitlePersonal: "Shared logins show up here",
      viewerTextPersonal: "When someone here shares a login or a key with you, it shows up here.",
    },
    skills: {
      title: "Teach your agents how you do things",
      text: "A skill holds the steps for a task, and agents open it when they need it.",
    },
    apps: {
      title: "Ask your agents from other apps",
      text: "Connect Claude or another app and ask for tasks without leaving it.",
    },
    access: {
      title: "Choose what each agent can use",
      text: "Connect a service and set each agent's access here.",
      viewerTitle: "Each agent's access shows up here",
      viewerText: "Whoever manages connected apps connects the first service.",
      action: "Connect a service",
    },
    board: {
      title: "See what matters on one board",
      text: "Add a widget, ask an agent for one or pin a block from the chat.",
      viewerTitle: "This board is taking shape",
      viewerText: "Whoever edits this board adds the widgets, and they show up here.",
    },
    computers: {
      title: "Bring another computer to your agents",
      text: "Connect a Mac mini at home or another server with a code.",
      viewerTitle: "Other computers show up here",
      viewerText: "Whoever connects computers adds them, and they show up here.",
    },
    connectors: {
      title: "Give your agents real tools",
      text: "Connect a service and they start reading and acting in it.",
      viewerTitle: "Your agents' tools show up here",
      viewerText: "Whoever manages connected apps connects the services below.",
    },
    audit: {
      title: "Nothing to review",
      text: "When an agent does something outside the conversation, it shows up here.",
    },
  },
  /** DougBot: the fork's credit in About (AGPL-3.0). */
  brand: {
    basedOn: "Based on DougBot by Codari Global, LLC · AGPL-3.0",
    source: "DougBot source code",
  },
  /** Cold-start redesign strings (shell and home); deferred sections merge from `keys.en.rest.ts`. */
  vidro: {
    ...shellEn,
    ...homeEn,
  },
};

const REST_KEYS = [
  "agentMail",
  "carplay",
  "shortcuts",
  "blocks",
  "choices",
  "chart",
  "code",
  "table",
  "names",
  "approval",
  "new",
  "share",
  "voice",
  "plus",
  "remind",
  "pins",
  "thread",
  "newMission",
  "mission",
  "task",
  "missions",
  "threads",
  "agents",
  "team",
  "agentEdit",
  "newAgent",
  "activity",
  "channelRef",
  "mention",
  "me",
  "delete",
  "files",
  "issues",
  "drive",
  "constellation",
  "memory",
  "wiki",
  "routines",
  "taskManager",
  "homeTools",
  "toSchedule",
  "agentLite",
  "agentInfo",
  "teamNow",
  "intentAgents",
  "outage",
  "browser",
  "computer",
  "devices",
  "connectors",
  "invite",
  "joinRequests",
  "invitePeople",
  "members",
  "reset",
  "onb",
  "dougOnb",
  "aiPanel",
  "ai",
  "settings",
  "roles",
  "vault",
  "dashboards",
  "kanban",
  "photo",
  "live",
  "talkAndroid",
  "usageSheet",
  "watch",
] as const;

let restCache: FeatureKeysEnRest | null = null;
const loadRest = (): FeatureKeysEnRest => {
  if (!restCache) {
    restCache = (require("./keys.en.rest") as { featureKeysEnRest: FeatureKeysEnRest }).featureKeysEnRest;
  }
  return restCache;
};

/**
 * Complete mobile feature strings (en): cold-start keys are own eager properties (so cold-start helpers like
 * `first-use.ts` reading `empty` never load `keys.en.rest.ts`), while deferred screen namespaces resolve lazily.
 */
const merged = Object.assign({}, featureKeysEnBoot) as Record<string, unknown>;
Object.defineProperty(merged, "vidro", {
  enumerable: true,
  configurable: true,
  get: () => ({ ...featureKeysEnBoot.vidro, ...loadRest().vidro }),
});
for (const key of REST_KEYS) {
  Object.defineProperty(merged, key, {
    enumerable: true,
    configurable: true,
    get: () => loadRest()[key],
  });
}

export const featureKeysEn = merged as unknown as DeepMerge<typeof featureKeysEnBoot, FeatureKeysEnRest>;
