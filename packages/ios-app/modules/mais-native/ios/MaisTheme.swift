import SwiftUI
import UIKit

enum MaisTheme {
  // MARK: Surfaces (Kettu flat obsidian hierarchy)
  static let canvas = color(0x111115)
  static let desk = color(0x0b0b0f)
  static let chrome = color(0x18181e)
  static let card = color(0x1c1c23)
  static let subtle = color(0x24242d)
  static let raised = color(0x2e2e3a)
  static let inset = color(0x22222b)
  static let tray = color(0x17171d)
  static let composerCard = color(0x202028)
  static let codeBlock = color(0x15151b)
  static let userBubble = color(0x252238)

  // MARK: Hairlines
  static let line = Color.white.opacity(0.08)
  static let lineStrong = Color.white.opacity(0.15)
  static let accentBorder = lavender.opacity(0.28)
  static let outline = color(0x474553)

  // MARK: Text hierarchy
  static let ink = color(0xeff0f5)
  static let ink2 = color(0xa2a0b3)
  static let ink3 = color(0x6e6c7f)
  static let muted = ink2

  // MARK: Mais brand & semantic tones (preserved original hue)
  static let accent = color(0x5e55ce)
  static let accentBright = color(0x7a71e8)
  static let accentSoft = accent.opacity(0.24)
  static let accentTint = accent.opacity(0.16)
  static let lavender = color(0xc5c0ff)
  static let onLavender = color(0x130068)
  static let cyan = color(0x00dbe9)
  static let cyanTint = cyan.opacity(0.14)
  static let green = color(0x10b981)
  static let greenTint = green.opacity(0.14)
  static let amber = color(0xf5a623)
  static let amberTint = amber.opacity(0.15)
  static let error = color(0xffb4ab)
  static let errorTint = Color(red: 1, green: 0.42, blue: 0.42).opacity(0.14)

  static let glass = LinearGradient(
    colors: [accentBright, accent],
    startPoint: .top,
    endPoint: .bottom
  )

  fileprivate static func color(_ hex: UInt32) -> Color {
    Color(red: Double((hex >> 16) & 0xff) / 255,
          green: Double((hex >> 8) & 0xff) / 255,
          blue: Double(hex & 0xff) / 255)
  }
}

struct MaisButtonStyle: ButtonStyle {
  enum Kind {
    case primary
    case tintedPrimary
    case secondary
    case destructive
    case quiet
  }

  enum Size {
    case small
    case regular
    case large
    case card

    var minHeight: CGFloat {
      switch self {
      case .small: 32
      case .regular: 38
      case .large: 48
      case .card: 44
      }
    }

    var cornerRadius: CGFloat {
      switch self {
      case .small: 9
      case .regular: 11
      case .large: 14
      case .card: 13
      }
    }

    var horizontalPadding: CGFloat {
      switch self {
      case .small: 12
      case .regular: 14
      case .large: 18
      case .card: 14
      }
    }

    var font: Font {
      switch self {
      case .small: .system(size: 13, weight: .medium)
      case .regular: .system(size: 14.5, weight: .medium)
      case .large: .system(size: 15.5, weight: .semibold)
      case .card: .system(size: 15, weight: .medium)
      }
    }
  }

  var kind: Kind = .secondary
  var size: Size = .regular
  var fill = false
  var pill = false
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    let radius = pill ? size.minHeight / 2 : size.cornerRadius
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    configuration.label
      .font(size.font)
      .lineLimit(1)
      .foregroundStyle(foreground)
      .padding(.horizontal, size.horizontalPadding)
      .frame(maxWidth: fill ? .infinity : nil, minHeight: size.minHeight)
      .background { background(shape) }
      .contentShape(shape)
      .opacity(configuration.isPressed ? 0.80 : (enabled ? 1 : 0.42))
      .scaleEffect(configuration.isPressed ? 0.98 : 1)
      .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
  }

  private var foreground: Color {
    switch kind {
    case .primary: .white
    case .tintedPrimary: MaisTheme.lavender
    case .secondary: MaisTheme.ink
    case .destructive: MaisTheme.error
    case .quiet: MaisTheme.ink2
    }
  }

  @ViewBuilder
  private func background(_ shape: RoundedRectangle) -> some View {
    switch kind {
    case .primary:
      shape.fill(MaisTheme.glass)
        .overlay {
          shape.strokeBorder(Color.white.opacity(0.16), lineWidth: 0.5)
        }
    case .tintedPrimary:
      shape.fill(MaisTheme.accentSoft)
        .overlay {
          shape.strokeBorder(MaisTheme.accentBorder, lineWidth: 0.5)
        }
    case .secondary:
      shape.fill(MaisTheme.card)
        .overlay {
          shape.strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5)
        }
    case .destructive:
      shape.fill(MaisTheme.errorTint)
        .overlay {
          shape.strokeBorder(MaisTheme.error.opacity(0.24), lineWidth: 0.5)
        }
    case .quiet:
      shape.fill(MaisTheme.subtle)
    }
  }
}

struct MaisPrimaryButtonStyle: ButtonStyle {
  var pill = false
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: pill ? 999 : 14, style: .continuous)
    configuration.label
      .foregroundStyle(.white)
      .background {
        if pill {
          Capsule().fill(MaisTheme.glass)
        } else {
          shape.fill(MaisTheme.glass)
        }
      }
      .overlay {
        if pill {
          Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 0.5)
        } else {
          shape.strokeBorder(Color.white.opacity(0.18), lineWidth: 0.5)
        }
      }
      .opacity(enabled ? (configuration.isPressed ? 0.86 : 1) : 0.42)
      .scaleEffect(configuration.isPressed ? 0.98 : 1)
      .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

struct MaisAgentMark: View {
  var size: CGFloat = 34

  private static let logo = Bundle.main.url(forResource: "MaisNativeAssets", withExtension: "bundle")
    .flatMap { Bundle(url: $0) }
    .flatMap { UIImage(named: "MaisMark", in: $0, compatibleWith: nil) }

  var body: some View {
    Group {
      if let logo = Self.logo {
        Image(uiImage: logo).resizable().scaledToFit()
      }
    }
    .frame(width: size, height: size)
    .clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
    .accessibilityHidden(true)
  }
}

/// Kettu-inspired 3x3 animated dot matrix drawn efficiently in a single Canvas pass.
struct MaisDotMatrix: View {
  var size: CGFloat = 13
  var color: Color = MaisTheme.lavender
  var active = true

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var isVisible = false

  // Clockwise perimeter order around the 3x3 grid; center (4) stays softly lit.
  private static let ringOrder: [Int: Int] = [
    0: 0, 1: 1, 2: 2, 5: 3, 8: 4, 7: 5, 6: 6, 3: 7
  ]
  private static let period: TimeInterval = 0.96

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 24, paused: reduceMotion || !active || !isVisible)) { context in
      let phase = (reduceMotion || !active)
        ? 0
        : (context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: Self.period) / Self.period)
      Canvas { ctx, canvasSize in
        let side = min(canvasSize.width, canvasSize.height)
        let dotDiameter = side * (2.6 / 12.0)
        let step = side / 3.0
        for index in 0..<9 {
          let row = index / 3
          let col = index % 3
          let opacity: Double
          if !active {
            opacity = 0.35
          } else if let stepIndex = Self.ringOrder[index] {
            let offset = Double(stepIndex) / 8.0
            let progress = (phase + 1.0 - offset).truncatingRemainder(dividingBy: 1.0)
            opacity = progress < 0.42 ? 1.0 - (progress / 0.42) * 0.78 : 0.22
          } else {
            opacity = 0.22
          }
          let center = CGPoint(x: step * (CGFloat(col) + 0.5), y: step * (CGFloat(row) + 0.5))
          let rect = CGRect(
            x: center.x - dotDiameter / 2,
            y: center.y - dotDiameter / 2,
            width: dotDiameter,
            height: dotDiameter
          )
          ctx.opacity = opacity
          ctx.fill(Path(ellipseIn: rect), with: .color(color))
        }
      }
    }
    .frame(width: size, height: size)
    .onAppear { isVisible = true }
    .onDisappear { isVisible = false }
    .accessibilityHidden(true)
  }
}

/// Compact Kettu status pill (rounded rect, subtle tinted background, optional leading symbol).
struct MaisPill: View {
  let title: String
  var color: Color = MaisTheme.lavender
  var tint: Color? = nil
  var icon: String? = nil
  var outline = false

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
    HStack(spacing: 4) {
      if let icon {
        Image(systemName: icon)
          .font(.system(size: 10.5, weight: .semibold))
      }
      Text(title)
        .font(.system(size: 11.5, weight: .medium))
        .lineLimit(1)
    }
    .foregroundStyle(outline ? MaisTheme.ink2 : color)
    .padding(.horizontal, 7.5)
    .frame(minHeight: 22)
    .background {
      if outline {
        shape.strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5)
      } else {
        shape.fill(tint ?? color.opacity(0.14))
      }
    }
    .fixedSize()
  }
}

struct MaisStatus: View {
  let title: String
  let color: Color

  var body: some View {
    HStack(spacing: 4.5) {
      Circle().fill(color).frame(width: 5, height: 5)
      Text(title).font(.system(size: 11.5, weight: .medium)).lineLimit(1)
    }
    .foregroundStyle(color)
    .padding(.horizontal, 8)
    .frame(minHeight: 22)
    .background(color.opacity(0.13), in: Capsule())
    .overlay { Capsule().strokeBorder(color.opacity(0.24), lineWidth: 0.5) }
    .fixedSize()
  }
}

struct MaisFilterChip: View {
  let title: String
  var count: Int? = nil
  let selected: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Text(title)
          .font(.system(size: 13.5, weight: selected ? .semibold : .medium))
        if let count {
          Text("\(count)")
            .font(.system(size: 12, weight: .medium).monospacedDigit())
            .foregroundStyle(selected ? MaisTheme.lavender.opacity(0.85) : MaisTheme.ink3)
        }
      }
      .foregroundStyle(selected ? MaisTheme.lavender : MaisTheme.ink2)
      .padding(.horizontal, 13)
      .frame(minHeight: 32)
      .background(selected ? MaisTheme.accentSoft : MaisTheme.subtle, in: Capsule())
      .overlay {
        Capsule()
          .strokeBorder(selected ? MaisTheme.accentBorder : MaisTheme.line, lineWidth: 0.5)
      }
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

struct MaisSegmentedControl<Value: Hashable>: View {
  @Binding var selection: Value
  let options: [Value]
  let title: (Value) -> String
  var badge: ((Value) -> String?)? = nil
  var icon: ((Value) -> String?)? = nil

  @Namespace private var thumbNamespace
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    HStack(spacing: 2) {
      ForEach(options, id: \.self) { option in
        let isSelected = selection == option
        let badgeText = badge?(option)
        let symbol = icon?(option)
        Button {
          if reduceMotion {
            selection = option
          } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
              selection = option
            }
          }
        } label: {
          HStack(spacing: 5) {
            if let symbol {
              Image(systemName: symbol)
                .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
            }
            Text(title(option))
              .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
              .lineLimit(1)
            if let badgeText {
              Text(badgeText)
                .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                .foregroundStyle(isSelected ? MaisTheme.lavender : MaisTheme.ink3)
            }
          }
          .foregroundStyle(isSelected ? MaisTheme.ink : MaisTheme.ink2)
          .padding(.horizontal, 12)
          .frame(height: 30)
          .background {
            if isSelected {
              Capsule()
                .fill(MaisTheme.raised)
                .overlay {
                  Capsule().strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5)
                }
                .matchedGeometryEffect(id: "mais-seg-thumb", in: thumbNamespace)
            }
          }
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
      }
    }
    .padding(3)
    .background(MaisTheme.subtle.opacity(0.92), in: Capsule())
    .overlay {
      Capsule().strokeBorder(MaisTheme.line, lineWidth: 0.5).allowsHitTesting(false)
    }
  }
}

struct MaisIconTile: View {
  var size: CGFloat = 38
  var radius: CGFloat = 11
  let symbol: String
  var tint: Color = MaisTheme.lavender
  var fill: Color = MaisTheme.accentTint
  var statusColor: Color? = nil

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    Image(systemName: symbol)
      .font(.system(size: size * 0.44, weight: .medium))
      .foregroundStyle(tint)
      .frame(width: size, height: size)
      .background(fill, in: shape)
      .overlay {
        shape.strokeBorder(MaisTheme.line, lineWidth: 0.5).allowsHitTesting(false)
      }
      .overlay(alignment: .topTrailing) {
        if let statusColor {
          Circle()
            .fill(statusColor)
            .frame(width: 9, height: 9)
            .overlay {
              Circle().strokeBorder(MaisTheme.canvas, lineWidth: 1.5)
            }
            .offset(x: 2, y: -2)
        }
      }
      .accessibilityHidden(true)
  }
}

/// Deterministic cool-toned palette anchored around Mais's indigo-lavender hue.
enum MaisBotTilePalette {
  struct Style {
    let top: Color
    let bottom: Color
    let iconColor: Color
    let symbol: String
  }

  private static let styles: [Style] = [
    Style(top: MaisTheme.color(0x3a3478), bottom: MaisTheme.color(0x231f4d), iconColor: MaisTheme.color(0xd3cfff), symbol: "sparkles"),
    Style(top: MaisTheme.color(0x264463), bottom: MaisTheme.color(0x182b3e), iconColor: MaisTheme.color(0x9be2ff), symbol: "cpu"),
    Style(top: MaisTheme.color(0x4a2f6b), bottom: MaisTheme.color(0x2b1a42), iconColor: MaisTheme.color(0xe3bfff), symbol: "wand.and.stars"),
    Style(top: MaisTheme.color(0x1f4b52), bottom: MaisTheme.color(0x142f34), iconColor: MaisTheme.color(0x7ff0ec), symbol: "terminal"),
    Style(top: MaisTheme.color(0x313c6e), bottom: MaisTheme.color(0x1c2345), iconColor: MaisTheme.color(0xb8c8ff), symbol: "bolt"),
    Style(top: MaisTheme.color(0x2a4a42), bottom: MaisTheme.color(0x182c28), iconColor: MaisTheme.color(0x88eccb), symbol: "cube")
  ]

  static func style(for key: String) -> Style {
    var hash: UInt64 = 5381
    for byte in key.utf8 {
      hash = ((hash &<< 5) &+ hash) &+ UInt64(byte)
    }
    return styles[Int(hash % UInt64(styles.count))]
  }
}

/// Static circular glass chrome button ground (never use inside scrolling rows).
struct MaisGlassCircle<Content: View>: View {
  var size: CGFloat = 36
  @ViewBuilder let content: () -> Content

  var body: some View {
    content()
      .frame(width: size, height: size)
      .background {
        Circle().fill(.ultraThinMaterial)
        Circle().fill(MaisTheme.chrome.opacity(0.72))
      }
      .overlay {
        Circle().strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5).allowsHitTesting(false)
      }
      .contentShape(Circle())
  }
}

/// Progressive scroll-edge mask fading `MaisTheme.canvas` under floating top controls.
struct MaisTopBarFade: View {
  var color: Color = MaisTheme.canvas
  var height: CGFloat = 72

  var body: some View {
    VStack(spacing: 0) {
      color
        .ignoresSafeArea(edges: .top)
        .frame(height: 0)
      LinearGradient(
        stops: [
          .init(color: color, location: 0),
          .init(color: color.opacity(0.94), location: 0.55),
          .init(color: color.opacity(0.68), location: 0.76),
          .init(color: color.opacity(0), location: 1)
        ],
        startPoint: .top,
        endPoint: .bottom
      )
      .frame(height: height)
    }
    .allowsHitTesting(false)
  }
}

struct MaisHairline: View {
  var color: Color = MaisTheme.line

  var body: some View {
    Rectangle()
      .fill(color)
      .frame(height: 0.5)
  }
}

enum MaisRelativeTime {
  private static let monthDayFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.dateFormat = "M/d"
    return formatter
  }()

  static func string(fromMs ms: Double) -> String {
    let date = Date(timeIntervalSince1970: ms / 1_000)
    let elapsed = Date().timeIntervalSince(date)
    if elapsed < 60 { return "刚刚" }
    let minutes = Int(elapsed / 60)
    if minutes < 60 { return "\(minutes) 分钟前" }
    let hours = Int(elapsed / 3_600)
    if hours < 24 { return "\(hours) 小时前" }
    if Calendar.current.isDateInYesterday(date) { return "昨天" }
    return monthDayFormatter.string(from: date)
  }
}

extension View {
  func maisCard(radius: CGFloat = 16, fill: Color = MaisTheme.card) -> some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    return background(fill, in: shape)
      .overlay {
        shape.strokeBorder(MaisTheme.line, lineWidth: 0.5).allowsHitTesting(false)
      }
  }

  func maisPanel(radius: CGFloat = 16, fill: Color = MaisTheme.card) -> some View {
    maisCard(radius: radius, fill: fill)
  }

  func maisGlassCapsule() -> some View {
    background {
      Capsule().fill(.ultraThinMaterial)
      Capsule().fill(MaisTheme.chrome.opacity(0.76))
    }
    .overlay { Capsule().strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5).allowsHitTesting(false) }
  }

  func maisSolidCapsule(fill: Color = MaisTheme.chrome) -> some View {
    background(fill, in: Capsule())
      .overlay { Capsule().strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5).allowsHitTesting(false) }
  }

  func maisNavigationBar() -> some View {
    toolbarBackground(MaisTheme.canvas.opacity(0.96), for: .navigationBar)
      .toolbarBackground(.visible, for: .navigationBar)
      .toolbarColorScheme(.dark, for: .navigationBar)
  }
}
