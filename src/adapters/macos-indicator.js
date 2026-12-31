// Shows which window is being controlled on macOS: a red frame around it and a red arrow that follows the mouse.
// Run by /usr/bin/osascript (JavaScript for Automation), not by Node.js, so no Xcode is needed.
// In the ObjC bridge a method without arguments is called just by naming it: `win.orderFrontRegardless`.
//
// Each line on stdin is the number of the window to follow from then on, or "x y" to point at that place on screen.
// Prints "ready" after the first window and ends when stdin closes, which also happens when the parent dies.
// Nothing outlives this process: its windows go with it and the user's own cursor is never changed.
// The argument "hidden" prepares everything but shows nothing. Used by automated tests.
/* global ObjC, $ */
ObjC.import('stdlib')
ObjC.import('AppKit')
ObjC.import('CoreGraphics')

const EDGE = 6
const ARROW = 48
const GLIDE_MS = 300
const TICK_SECONDS = 0.03
// The tip of the arrow is at the top left of a 32 x 32 square.
const SHAPE = [
  [1, 1],
  [1, 24],
  [6.5, 19],
  [10.5, 28],
  [14.5, 26],
  [10.5, 17.5],
  [18, 17.5],
]

// Places are measured from the top left of the main screen, as the driver does.

const covers = (screens, x, y) => screens.some((s) => x >= s.x && x < s.x + s.width && y >= s.y && y < s.y + s.height)
const clamp = (value, low, high) => Math.max(low, Math.min(high, value))

// The frame stays outside the window, so it covers nothing. A side that would leave the screen is drawn just inside.
// Another screen may continue past an edge, so each side is checked on its own.
function outerFrame(window, screens) {
  const left = window.x - EDGE
  const top = window.y - EDGE
  const right = window.x + window.width + EDGE
  const bottom = window.y + window.height + EDGE
  const x = (left + right) / 2
  const y = (top + bottom) / 2
  const s = screens.find((one) => covers([one], x, y)) || screens[0]
  const midX = clamp(x, s.x, s.x + s.width - 1)
  const midY = clamp(y, s.y, s.y + s.height - 1)
  const l = covers(screens, left, midY) ? left : Math.max(left, s.x)
  const t = covers(screens, midX, top) ? top : Math.max(top, s.y)
  const r = covers(screens, right - 1, midY) ? right : Math.min(right, s.x + s.width)
  const b = covers(screens, midX, bottom - 1) ? bottom : Math.min(bottom, s.y + s.height)
  return { x: l, y: t, width: r - l, height: b - t }
}

// Top, bottom, left, right.
function sides({ x, y, width, height }) {
  return [
    { x, y, width, height: EDGE },
    { x, y: y + height - EDGE, width, height: EDGE },
    { x, y, width: EDGE, height },
    { x: x + width - EDGE, y, width: EDGE, height },
  ]
}

function parseLine(line) {
  if (/^\d+$/.test(line)) return { window: Number(line) }
  const place = /^(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)$/.exec(line)
  return place ? { point: { x: Number(place[1]), y: Number(place[2]) } } : {}
}

function windowList(option, id) {
  const ref = $.CGWindowListCopyWindowInfo(option, id)
  const list = ObjC.deepUnwrap(ref)
  return Array.isArray(list) ? list : ObjC.deepUnwrap(ObjC.castRefToObject(ref))
}

// Where the window is, or undefined when it is closed, minimized or on another space. Titles are never read.
function windowBounds(id) {
  // 8 is kCGWindowListOptionIncludingWindow.
  const found = (windowList(8, id) || []).find((w) => w.kCGWindowNumber === id)
  if (!found || !found.kCGWindowIsOnscreen) return undefined
  const { X, Y, Width, Height } = found.kCGWindowBounds
  return { x: X, y: Y, width: Width, height: Height }
}

function readScreens() {
  const list = $.NSScreen.screens
  const frames = []
  for (let i = 0; i < Number(list.count); i++) frames.push(list.objectAtIndex(i).frame)
  // AppKit measures up from the bottom of the main screen, which comes first.
  const base = frames[0].size.height
  const screens = frames.map(({ origin, size }) => ({
    x: origin.x,
    y: base - origin.y - size.height,
    width: size.width,
    height: size.height,
  }))
  return { base, screens }
}

function overlay(color) {
  // Borderless, buffered.
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, ARROW, ARROW), 0, 2, false)
  win.opaque = false
  win.backgroundColor = color
  win.hasShadow = false
  // Lets clicks through.
  win.ignoresMouseEvents = true
  // Above the menu bar.
  win.level = 25
  // All spaces, stationary, not in the window cycle, also over full screen apps.
  win.collectionBehavior = 1 | 16 | 64 | 256
  // Keeps it out of captures where macOS still honors that.
  win.sharingType = 0
  return win
}

function arrowImage() {
  const image = $.NSImage.alloc.initWithSize($.NSMakeSize(ARROW, ARROW))
  const path = $.NSBezierPath.bezierPath
  SHAPE.forEach(([x, y], i) => {
    const at = $.NSMakePoint((x * ARROW) / 32, ARROW - (y * ARROW) / 32)
    if (i === 0) path.moveToPoint(at)
    else path.lineToPoint(at)
  })
  path.closePath
  path.lineWidth = 2
  image.lockFocus
  $.NSColor.redColor.setFill
  path.fill
  $.NSColor.whiteColor.setStroke
  path.stroke
  image.unlockFocus
  return image
}

function arrowWindow(image) {
  const win = overlay($.NSColor.clearColor)
  const view = $.NSImageView.alloc.initWithFrame($.NSMakeRect(0, 0, ARROW, ARROW))
  view.image = image
  win.contentView = view
  return win
}

function run(argv) {
  const hidden = argv.indexOf('hidden') >= 0
  const app = $.NSApplication.sharedApplication
  // Accessory: no Dock icon and the controlled app stays in front.
  app.setActivationPolicy(1)

  const image = arrowImage()
  const frame = [0, 1, 2, 3].map(() => overlay($.NSColor.redColor))
  const cursor = arrowWindow(image)
  const pointer = arrowWindow(image)
  let { base, screens } = readScreens()

  const put = (win, { x, y, width, height }) => {
    win.setFrameDisplay($.NSMakeRect(x, base - y - height, width, height), true)
    if (!hidden) win.orderFrontRegardless
  }
  const away = (win) => win.orderOut($())
  // Two points away, so the place itself is never covered when something checks what is on top there.
  const putArrow = (win, at) => put(win, { x: at.x + 2, y: at.y + 2, width: ARROW, height: ARROW })
  const mouse = () => {
    const at = $.NSEvent.mouseLocation
    return { x: at.x, y: base - at.y }
  }
  const say = (text) =>
    $.NSFileHandle.fileHandleWithStandardOutput.writeData($(`${text}\n`).dataUsingEncoding($.NSUTF8StringEncoding))

  let target
  let ready = false
  let shown = ''
  let nextLook = 0
  let movedAt = 0
  let cursorAt = ''
  let pointed
  let glide

  const followWindow = (now) => {
    if (now < nextLook) return
    const bounds = hidden ? { x: 10, y: 10, width: 200, height: 100 } : windowBounds(target)
    const key = bounds ? JSON.stringify(bounds) : ''
    if (key !== shown) {
      shown = key
      movedAt = now
      // The place it points at has moved with the window.
      glide = pointed = undefined
      away(pointer)
      if (bounds) {
        ;({ base, screens } = readScreens())
        sides(outerFrame(bounds, screens)).forEach((side, i) => put(frame[i], side))
      } else frame.forEach(away)
    }
    // Looks often only while the window is moving.
    nextLook = now + (now - movedAt < 1000 ? 50 : 200)
  }

  const followMouse = () => {
    const at = mouse()
    const key = `${at.x} ${at.y}`
    if (key === cursorAt) return
    cursorAt = key
    putArrow(cursor, at)
  }

  const movePointer = (now) => {
    if (!glide) return
    const t = Math.min(1, (now - glide.since) / GLIDE_MS)
    const k = t * (2 - t)
    const { from, to } = glide
    putArrow(pointer, { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k })
    if (t >= 1) glide = undefined
  }

  const tick = () => {
    if (target === undefined) return
    const now = Date.now()
    followWindow(now)
    followMouse()
    movePointer(now)
    if (ready) return
    // Tests must notice when the window list cannot be read. Users must hear that nothing is shown.
    if (hidden ? !Array.isArray(windowList(1, 0)) : !shown) $.exit(1)
    ready = true
    say('ready')
  }

  const take = (line) => {
    const { window, point } = parseLine(line)
    if (window !== undefined) {
      if (window !== target) nextLook = 0
      target = window
    }
    if (point && shown) {
      // Starts at the mouse the first time, then at the place it pointed at before.
      glide = { from: pointed || mouse(), to: point, since: Date.now() }
      pointed = point
    }
  }

  // An exception must end the process, or it would stay around showing nothing.
  const guarded = (work) => () => {
    try {
      work()
    } catch {
      $.exit(1)
    }
  }

  const stdin = $.NSFileHandle.fileHandleWithStandardInput
  let rest = ''
  const read = () => {
    const data = stdin.availableData
    if (Number(data.length) === 0) $.exit(0)
    const lines = (rest + $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js).split('\n')
    rest = lines.pop()
    lines.forEach(take)
    stdin.waitForDataInBackgroundAndNotify
  }

  ObjC.registerSubclass({
    name: 'OmniIndicator',
    methods: {
      'read:': { types: ['void', ['id']], implementation: guarded(read) },
      'tick:': { types: ['void', ['id']], implementation: guarded(tick) },
    },
  })
  const events = $.OmniIndicator.alloc.init
  $.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
    events,
    'read:',
    $.NSFileHandleDataAvailableNotification,
    stdin,
  )
  stdin.waitForDataInBackgroundAndNotify
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(TICK_SECONDS, events, 'tick:', $(), true)
  app.run
}
