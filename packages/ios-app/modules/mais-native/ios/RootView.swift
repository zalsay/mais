import SwiftUI
import UIKit

struct RootView: View {
  private struct PushRegistration: Equatable {
    let accountID: UUID?
    let foreground: Bool
    let device: MaisPushNotifications.Registration?
  }

  @StateObject private var account = AccountSession()
  @StateObject private var push = MaisPushNotifications.shared
  @State private var isInForeground = UIApplication.shared.applicationState != .background

  var body: some View {
    Group {
      if let identity = account.identity {
        SignedInView(identity: identity, account: account, isInForeground: isInForeground)
          .id(identity.id)
      } else {
        NavigationStack {
          LoginView(account: account)
        }
      }
    }
    .background(MaisTheme.canvas.ignoresSafeArea())
    .foregroundStyle(MaisTheme.ink)
    .tint(MaisTheme.lavender)
    .onAppear { isInForeground = UIApplication.shared.applicationState != .background }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
      isInForeground = true
    }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
      isInForeground = false
    }
    .task { await account.restore() }
    .task(id: isInForeground ? account.identity?.id : nil) {
      if isInForeground && account.identity != nil { await push.register() }
    }
    .task(id: PushRegistration(accountID: account.identity?.id, foreground: isInForeground, device: push.registration)) {
      if isInForeground, let identity = account.identity, let registration = push.registration {
        await push.sync(registration, to: identity.client)
      }
    }
  }
}

private struct SignedInView: View {
  private enum Tab: Int, CaseIterable {
    case todos
    case chat
    case workspace
    case account

    var title: String {
      switch self {
      case .todos: "待办"
      case .chat: "对话"
      case .workspace: "工作台"
      case .account: "我的"
      }
    }

    var icon: String {
      switch self {
      case .todos: "checklist"
      case .chat: "bubble.left.and.bubble.right"
      case .workspace: "square.grid.2x2"
      case .account: "person.crop.circle"
      }
    }
  }

  let identity: AccountSession.Identity
  @ObservedObject var account: AccountSession
  let isInForeground: Bool
  @State private var tab = Tab.todos
  @State private var keyboardVisible = false
  @ObservedObject private var push = MaisPushNotifications.shared

  var body: some View {
    VStack(spacing: 0) {
      pages.frame(maxWidth: .infinity, maxHeight: .infinity)
      if !keyboardVisible { navigation }
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
      keyboardVisible = true
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
      keyboardVisible = false
    }
    .task(id: push.destination) {
      guard let destination = push.destination else { return }
      tab = destination == .chat ? .chat : .todos
      push.destination = nil
    }
  }

  private var pages: some View {
    TabView(selection: $tab) {
      TodoView(client: identity.client, active: tab == .todos && isInForeground, expire: expire)
        .toolbar(.hidden, for: .tabBar)
        .tabItem { Label(Tab.todos.title, systemImage: Tab.todos.icon) }
        .tag(Tab.todos)

      NavigationStack {
        ChatScreen(title: "Mais", client: identity.client, target: .bot,
                   active: tab == .chat && isInForeground, isSelected: tab == .chat, expire: expire)
      }
      .toolbar(.hidden, for: .tabBar)
      .tabItem { Label(Tab.chat.title, systemImage: Tab.chat.icon) }
      .tag(Tab.chat)

      NavigationStack {
        WorkspaceView(client: identity.client, active: tab == .workspace && isInForeground, expire: expire)
      }
      .toolbar(.hidden, for: .tabBar)
      .tabItem { Label(Tab.workspace.title, systemImage: Tab.workspace.icon) }
      .tag(Tab.workspace)

      NavigationStack {
        profile
      }
      .toolbar(.hidden, for: .tabBar)
      .tabItem { Label(Tab.account.title, systemImage: Tab.account.icon) }
      .tag(Tab.account)
    }
  }

  private var navigation: some View {
    HStack(spacing: 4) {
      ForEach(Tab.allCases, id: \.self) { destination in
        let selected = destination == tab
        Button {
          tab = destination
        } label: {
          VStack(spacing: 4) {
            Image(systemName: destination.icon)
              .font(.system(size: 18, weight: selected ? .semibold : .regular))
            Text(destination.title)
              .font(.caption2.weight(selected ? .semibold : .medium))
          }
          .foregroundStyle(selected ? MaisTheme.lavender : MaisTheme.muted)
          .frame(maxWidth: .infinity, minHeight: 46)
          .background(selected ? MaisTheme.accent.opacity(0.24) : Color.clear, in: Capsule())
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
    .padding(5)
    .maisGlassCapsule()
    .frame(maxWidth: 420)
    .padding(.horizontal, 22)
    .padding(.top, 6)
    .padding(.bottom, 3)
    .background(alignment: .bottom) {
      LinearGradient(colors: [MaisTheme.canvas.opacity(0), MaisTheme.canvas],
                     startPoint: .top, endPoint: .bottom)
        .ignoresSafeArea(edges: .bottom)
    }
  }

  private var profile: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        HStack(spacing: 14) {
          MaisAgentMark(size: 50)
          VStack(alignment: .leading, spacing: 4) {
            Text(identity.user.displayName ?? identity.user.username)
              .font(.title2.weight(.semibold))
            if let name = identity.user.displayName, name != identity.user.username {
              Text(identity.user.username).font(.footnote).foregroundStyle(MaisTheme.muted)
            }
          }
          Spacer(minLength: 0)
        }
        .padding(18)
        .maisPanel()

        VStack(spacing: 0) {
          profileRow("Hub 地址", value: identity.client.baseURL.absoluteString, icon: "globe")
          Divider().overlay(MaisTheme.outline.opacity(0.4))
          profileRow("版本", value: version, icon: "info.circle")
        }
        .padding(.horizontal, 15)
        .maisPanel()

        Button(role: .destructive) {
          Task { await account.logout() }
        } label: {
          Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(MaisTheme.error)
            .frame(maxWidth: .infinity, minHeight: 48)
            .maisPanel(radius: 24)
        }
        .buttonStyle(.plain)
        .disabled(account.busy)
      }
      .frame(maxWidth: 560)
      .padding(20)
      .frame(maxWidth: .infinity)
    }
    .background(MaisTheme.canvas)
    .toolbar(.hidden, for: .navigationBar)
  }

  private func profileRow(_ label: String, value: String, icon: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Label(label, systemImage: icon)
        .font(.subheadline)
        .foregroundStyle(MaisTheme.lavender)
        .fixedSize()
      Spacer(minLength: 8)
      Text(value)
        .font(.footnote)
        .foregroundStyle(MaisTheme.muted)
        .multilineTextAlignment(.trailing)
    }
    .padding(.vertical, 14)
  }

  private var version: String {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    return "\(version) (\(build))"
  }

  private func expire() {
    account.expire(identity.id)
  }
}
