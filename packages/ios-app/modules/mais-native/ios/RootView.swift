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
    case workspace
    case todos
    case account
    case chat

    static let capsuleTabs: [Tab] = [.workspace, .todos, .account]

    var title: String {
      switch self {
      case .workspace: "工作台"
      case .todos: "待办"
      case .account: "我的"
      case .chat: "对话"
      }
    }

    var icon: String {
      switch self {
      case .workspace: "square.grid.2x2"
      case .todos: "checklist"
      case .account: "person.crop.circle"
      case .chat: "bubble.left.and.bubble.right"
      }
    }
  }

  let identity: AccountSession.Identity
  @ObservedObject var account: AccountSession
  let isInForeground: Bool
  @StateObject private var todoStore: TodoStore
  @State private var tab = Tab.workspace
  @State private var workspaceInChat = false
  @State private var keyboardVisible = false
  @State private var hubCopied = false
  @ObservedObject private var push = MaisPushNotifications.shared

  init(identity: AccountSession.Identity, account: AccountSession, isInForeground: Bool) {
    self.identity = identity
    self.account = account
    self.isInForeground = isInForeground
    let expireID = identity.id
    let acct = account
    _todoStore = StateObject(wrappedValue: TodoStore(client: identity.client) {
      acct.expire(expireID)
    })
  }

  private var userDisplayName: String {
    identity.user.displayName ?? identity.user.username
  }

  private var userInitial: String {
    let trimmed = userDisplayName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let first = trimmed.first else { return "M" }
    return String(first).uppercased()
  }

  var body: some View {
    ZStack(alignment: .bottom) {
      pages.frame(maxWidth: .infinity, maxHeight: .infinity)

      if !keyboardVisible && !workspaceInChat {
        VStack(spacing: 10) {
          if tab != .todos && tab != .chat && !todoStore.tasks.isEmpty {
            needsYouDock
          }
          navigation
        }
        .padding(.bottom, 4)
        .background(alignment: .bottom) {
          LinearGradient(
            stops: [
              .init(color: MaisTheme.canvas.opacity(0), location: 0),
              .init(color: MaisTheme.canvas.opacity(0.72), location: 0.55),
              .init(color: MaisTheme.canvas, location: 1)
            ],
            startPoint: .top,
            endPoint: .bottom
          )
          .frame(height: 112)
          .ignoresSafeArea(edges: .bottom)
          .allowsHitTesting(false)
        }
        .transition(.opacity)
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
      keyboardVisible = true
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
      keyboardVisible = false
    }
    .task(id: isInForeground) {
      await todoStore.poll(active: isInForeground, paused: false)
    }
    .task(id: push.destination) {
      guard let destination = push.destination else { return }
      tab = destination == .chat ? .chat : .todos
      push.destination = nil
    }
  }

  private var pages: some View {
    TabView(selection: $tab) {
      NavigationStack {
        WorkspaceView(
          client: identity.client,
          active: tab == .workspace && isInForeground,
          todoCount: todoStore.tasks.count,
          userInitial: userInitial,
          onOpenProfile: { tab = .account },
          onOpenTodos: { tab = .todos },
          onInChatChanged: { workspaceInChat = $0 },
          expire: expire
        )
      }
      .toolbar(.hidden, for: .tabBar)
      .tabItem { Label(Tab.workspace.title, systemImage: Tab.workspace.icon) }
      .tag(Tab.workspace)

      TodoView(
        store: todoStore,
        client: identity.client,
        active: tab == .todos && isInForeground,
        expire: expire
      )
      .toolbar(.hidden, for: .tabBar)
      .tabItem { Label(Tab.todos.title, systemImage: Tab.todos.icon) }
      .tag(Tab.todos)

      NavigationStack {
        profile
      }
      .toolbar(.hidden, for: .tabBar)
      .tabItem { Label(Tab.account.title, systemImage: Tab.account.icon) }
      .tag(Tab.account)

      NavigationStack {
        ChatScreen(
          title: "Mais",
          client: identity.client,
          target: .bot,
          active: tab == .chat && isInForeground,
          isSelected: tab == .chat,
          expire: expire
        )
        .padding(.bottom, keyboardVisible ? 0 : 66)
        .background(MaisTheme.canvas)
      }
      .toolbar(.hidden, for: .tabBar)
      .tabItem { Label(Tab.chat.title, systemImage: Tab.chat.icon) }
      .tag(Tab.chat)
    }
  }

  private var needsYouDock: some View {
    Button {
      tab = .todos
    } label: {
      HStack(spacing: 11) {
        ZStack {
          Circle()
            .fill(MaisTheme.accentSoft)
            .frame(width: 32, height: 32)
          Image(systemName: "checklist")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(MaisTheme.lavender)
        }

        VStack(alignment: .leading, spacing: 1.5) {
          Text("\(todoStore.tasks.count) 项待确认")
            .font(.system(size: 13.5, weight: .semibold).monospacedDigit())
            .foregroundStyle(MaisTheme.ink)
          if let first = todoStore.tasks.first {
            Text(first.title)
              .font(.system(size: 12))
              .foregroundStyle(MaisTheme.ink2)
              .lineLimit(1)
          }
        }

        Spacer(minLength: 6)

        Image(systemName: "chevron.right")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(MaisTheme.ink3)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)
      .background {
        RoundedRectangle(cornerRadius: 22, style: .continuous)
          .fill(MaisTheme.card.opacity(0.96))
          .shadow(color: Color.black.opacity(0.28), radius: 14, y: 5)
      }
      .overlay {
        RoundedRectangle(cornerRadius: 22, style: .continuous)
          .strokeBorder(MaisTheme.accentBorder, lineWidth: 0.5)
          .allowsHitTesting(false)
      }
      .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
    .buttonStyle(.plain)
    .frame(maxWidth: 420)
    .padding(.horizontal, 18)
  }

  private var navigation: some View {
    let chatSelected = tab == .chat
    return HStack(spacing: 10) {
      HStack(spacing: 2) {
        ForEach(Tab.capsuleTabs, id: \.self) { destination in
          let selected = destination == tab
          let showTodoDot = destination == .todos && !todoStore.tasks.isEmpty
          Button {
            tab = destination
          } label: {
            VStack(spacing: 3) {
              ZStack(alignment: .topTrailing) {
                Image(systemName: destination.icon)
                  .font(.system(size: 17, weight: selected ? .semibold : .regular))
                if showTodoDot {
                  Circle()
                    .fill(MaisTheme.lavender)
                    .frame(width: 6, height: 6)
                    .offset(x: 5, y: -2)
                }
              }
              Text(destination.title)
                .font(.system(size: 10.5, weight: selected ? .semibold : .medium))
            }
            .foregroundStyle(selected ? MaisTheme.lavender : MaisTheme.ink2)
            .frame(maxWidth: .infinity, minHeight: 46)
            .background(selected ? MaisTheme.accentSoft : Color.clear, in: Capsule())
            .contentShape(Capsule())
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }
      .padding(4)
      .frame(height: 56)
      .maisGlassCapsule()

      Button {
        tab = .chat
      } label: {
        ZStack {
          if chatSelected {
            Circle()
              .fill(MaisTheme.glass)
              .shadow(color: MaisTheme.accent.opacity(0.45), radius: 10, y: 4)
              .overlay {
                Circle().strokeBorder(Color.white.opacity(0.20), lineWidth: 0.5)
              }
          } else {
            MaisGlassCircle(size: 56) { Color.clear }
          }
          Image(systemName: Tab.chat.icon)
            .font(.system(size: 20, weight: chatSelected ? .semibold : .medium))
            .foregroundStyle(chatSelected ? .white : MaisTheme.ink)
        }
        .frame(width: 56, height: 56)
        .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("对话")
      .accessibilityAddTraits(chatSelected ? .isSelected : [])
    }
    .frame(maxWidth: 420)
    .padding(.horizontal, 18)
  }

  private var profile: some View {
    ScrollView {
      VStack(spacing: 22) {
        VStack(spacing: 10) {
          MaisAgentMark(size: 72)
            .shadow(color: MaisTheme.accent.opacity(0.32), radius: 22, y: 8)
          Text(userDisplayName)
            .font(.system(size: 22, weight: .bold))
            .tracking(-0.3)
            .foregroundStyle(MaisTheme.ink)
          if let name = identity.user.displayName, name != identity.user.username {
            Text(identity.user.username)
              .font(.system(size: 14))
              .foregroundStyle(MaisTheme.ink2)
          }
        }
        .padding(.top, 26)
        .padding(.bottom, 6)

        VStack(spacing: 0) {
          Button {
            UIPasteboard.general.string = identity.client.baseURL.absoluteString
            hubCopied = true
            Task { @MainActor in
              try? await Task.sleep(for: .milliseconds(1600))
              hubCopied = false
            }
          } label: {
            HStack(spacing: 12) {
              Image(systemName: "globe")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(MaisTheme.lavender)
                .frame(width: 22)
              Text("Hub 地址")
                .font(.system(size: 15))
                .foregroundStyle(MaisTheme.ink)
              Spacer(minLength: 8)
              if hubCopied {
                HStack(spacing: 4) {
                  Image(systemName: "checkmark")
                  Text("已复制")
                }
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(MaisTheme.green)
              } else {
                Text(identity.client.baseURL.absoluteString)
                  .font(.system(size: 13))
                  .foregroundStyle(MaisTheme.ink2)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)

          MaisHairline().padding(.leading, 50)

          HStack(spacing: 12) {
            Image(systemName: "checkmark.shield")
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(MaisTheme.green)
              .frame(width: 22)
            Text("连接状态")
              .font(.system(size: 15))
              .foregroundStyle(MaisTheme.ink)
            Spacer()
            HStack(spacing: 5) {
              Circle().fill(MaisTheme.green).frame(width: 6, height: 6)
              Text("已登录")
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(MaisTheme.green)
            }
          }
          .padding(.horizontal, 16)
          .frame(minHeight: 52)

          MaisHairline().padding(.leading, 50)

          HStack(spacing: 12) {
            Image(systemName: "info.circle")
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(MaisTheme.ink2)
              .frame(width: 22)
            Text("版本")
              .font(.system(size: 15))
              .foregroundStyle(MaisTheme.ink)
            Spacer()
            Text(version)
              .font(.system(size: 13.5).monospacedDigit())
              .foregroundStyle(MaisTheme.ink2)
          }
          .padding(.horizontal, 16)
          .frame(minHeight: 52)
        }
        .maisCard(radius: 18)

        Button(role: .destructive) {
          Task { await account.logout() }
        } label: {
          HStack(spacing: 8) {
            Image(systemName: "rectangle.portrait.and.arrow.right")
              .font(.system(size: 15, weight: .medium))
            Text("退出登录")
              .font(.system(size: 15.5, weight: .semibold))
          }
          .foregroundStyle(MaisTheme.error)
          .frame(maxWidth: .infinity, minHeight: 50)
          .maisCard(radius: 18)
          .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(account.busy)
      }
      .frame(maxWidth: 560)
      .padding(.horizontal, 18)
      .padding(.bottom, 110)
      .frame(maxWidth: .infinity)
    }
    .background(MaisTheme.desk.ignoresSafeArea())
    .toolbar(.hidden, for: .navigationBar)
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
