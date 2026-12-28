import SwiftUI
import UIKit

enum MaisTheme {
  static let canvas = color(0x0e0e0e)
  static let chrome = color(0x1b1b1b)
  static let card = color(0x1f1f1f)
  static let inset = color(0x2a2a2a)
  static let outline = color(0x474553)
  static let ink = color(0xe2e2e2)
  static let muted = color(0xa9a5b7)
  static let accent = color(0x5e55ce)
  static let lavender = color(0xc5c0ff)
  static let onLavender = color(0x130068)
  static let cyan = color(0x00dbe9)
  static let green = color(0x10b981)
  static let error = color(0xffb4ab)

  static let glass = LinearGradient(
    colors: [color(0x9a93ff), accent, color(0x372ca5)],
    startPoint: .topLeading,
    endPoint: .bottomTrailing
  )

  private static func color(_ hex: UInt32) -> Color {
    Color(red: Double((hex >> 16) & 0xff) / 255,
          green: Double((hex >> 8) & 0xff) / 255,
          blue: Double(hex & 0xff) / 255)
  }
}

struct MaisPrimaryButtonStyle: ButtonStyle {
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .foregroundStyle(.white)
      .background(MaisTheme.glass, in: Capsule())
      .overlay {
        Capsule().strokeBorder(
          LinearGradient(colors: [.white.opacity(0.68), MaisTheme.lavender.opacity(0.3)],
                         startPoint: .top, endPoint: .bottom),
          lineWidth: 1
        )
      }
      .shadow(color: MaisTheme.accent.opacity(enabled ? 0.42 : 0), radius: 9, y: 4)
      .opacity(enabled ? 1 : 0.45)
      .scaleEffect(configuration.isPressed ? 0.96 : 1)
      .animation(.easeOut(duration: 0.15), value: configuration.isPressed)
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
    .clipShape(RoundedRectangle(cornerRadius: size * 0.23))
    .accessibilityHidden(true)
  }
}

struct MaisStatus: View {
  let title: String
  let color: Color

  var body: some View {
    HStack(spacing: 5) {
      Circle().fill(color).frame(width: 5, height: 5)
      Text(title).font(.caption2.weight(.medium))
    }
    .foregroundStyle(color)
    .padding(.horizontal, 9)
    .padding(.vertical, 5)
    .background(color.opacity(0.12), in: Capsule())
    .overlay { Capsule().strokeBorder(color.opacity(0.26)) }
    .fixedSize()
  }
}

extension View {
  func maisPanel(radius: CGFloat = 16, fill: Color = MaisTheme.card) -> some View {
    background(fill, in: RoundedRectangle(cornerRadius: radius))
      .overlay {
        RoundedRectangle(cornerRadius: radius)
          .strokeBorder(MaisTheme.outline.opacity(0.58))
          .allowsHitTesting(false)
      }
  }

  func maisGlassCapsule() -> some View {
    background {
      Capsule().fill(.ultraThinMaterial)
      Capsule().fill(MaisTheme.chrome.opacity(0.74))
    }
    .overlay { Capsule().strokeBorder(MaisTheme.outline.opacity(0.8)).allowsHitTesting(false) }
  }

  func maisSolidCapsule(fill: Color = MaisTheme.chrome) -> some View {
    background(fill, in: Capsule())
      .overlay { Capsule().strokeBorder(MaisTheme.outline.opacity(0.8)).allowsHitTesting(false) }
  }

  func maisNavigationBar() -> some View {
    toolbarBackground(MaisTheme.chrome.opacity(0.94), for: .navigationBar)
      .toolbarBackground(.visible, for: .navigationBar)
      .toolbarColorScheme(.dark, for: .navigationBar)
  }
}
