import Security
import SwiftUI

@MainActor
final class AccountSession: ObservableObject {
  struct Identity: Identifiable {
    let id = UUID()
    let client: HubClient
    let user: HubAccount
  }

  @Published private(set) var identity: Identity?
  @Published private(set) var busy = false
  @Published private(set) var notice: String?
  @Published private(set) var hubAddress = UserDefaults.standard.string(forKey: "mais.hub") ?? HubClient.defaultAddress

  private var checked = false

  func restore() async {
    guard !checked, !busy else { return }
    checked = true
    busy = true
    defer { busy = false }
    do {
      var client = try HubClient(address: hubAddress)
      guard let cookie = try readCookie(client) else { return }
      client.cookie = cookie
      guard let user = try await client.status() else {
        try? storeCookie(nil, client: client)
        return
      }
      identity = Identity(client: client, user: user)
    } catch {
      notice = "恢复登录失败：\(error.localizedDescription)"
    }
  }

  func login(address: String? = nil, username: String, password: String) async {
    guard !busy else { return }
    busy = true
    notice = nil
    defer { busy = false }
    do {
      let targetAddress = (address ?? hubAddress).trimmingCharacters(in: .whitespacesAndNewlines)
      var client = try HubClient(address: targetAddress)
      let (user, cookie) = try await client.login(username: username, password: password)
      try storeCookie(cookie, client: client)
      client.cookie = cookie
      hubAddress = client.baseURL.absoluteString
      UserDefaults.standard.set(hubAddress, forKey: "mais.hub")
      identity = Identity(client: client, user: user)
    } catch {
      notice = error.localizedDescription
    }
  }

  func logout() async {
    guard let identity, !busy else { return }
    busy = true
    defer { busy = false }
    clear(identity)
    do {
      let _: HubReceipt = try await identity.client.json("auth/logout", body: [:])
    } catch {
      notice = "已清除本地登录。Hub 会话撤销未确认。"
    }
  }

  func expire(_ id: UUID) {
    guard let identity, identity.id == id else { return }
    clear(identity)
    notice = "会话已过期，请重新登录。"
  }

  private func clear(_ identity: Identity) {
    try? storeCookie(nil, client: identity.client)
    self.identity = nil
  }

  private func keychainQuery(_ client: HubClient) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "Mais.HubSession",
      kSecAttrAccount as String: client.baseURL.absoluteString
    ]
  }

  private func readCookie(_ client: HubClient) throws -> String? {
    var query = keychainQuery(client)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else { throw keychainError(status) }
    return String(decoding: data, as: UTF8.self)
  }

  private func storeCookie(_ cookie: String?, client: HubClient) throws {
    let query = keychainQuery(client)
    guard let cookie else {
      let status = SecItemDelete(query as CFDictionary)
      if status != errSecSuccess && status != errSecItemNotFound { throw keychainError(status) }
      return
    }
    let value = Data(cookie.utf8)
    let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: value] as CFDictionary)
    if status == errSecSuccess { return }
    guard status == errSecItemNotFound else { throw keychainError(status) }
    var entry = query
    entry[kSecValueData as String] = value
    entry[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    let inserted = SecItemAdd(entry as CFDictionary, nil)
    if inserted != errSecSuccess { throw keychainError(inserted) }
  }

  private func keychainError(_ status: OSStatus) -> NSError {
    NSError(domain: NSOSStatusErrorDomain, code: Int(status),
            userInfo: [NSLocalizedDescriptionKey: "无法访问 iPhone 钥匙串（\(status)）。"])
  }
}

struct LoginView: View {
  @ObservedObject var account: AccountSession
  @State private var hubURL: String
  @State private var username = ""
  @State private var password = ""

  init(account: AccountSession) {
    self.account = account
    _hubURL = State(initialValue: account.hubAddress)
  }

  private var trimmedHubURL: String {
    hubURL.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var isDefaultHubURL: Bool {
    trimmedHubURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
      == HubClient.defaultAddress.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 28) {
        VStack(alignment: .leading, spacing: 16) {
          MaisAgentMark(size: 60)
          Text("Mais")
            .font(.largeTitle.bold())
            .tracking(-0.6)
            .accessibilityAddTraits(.isHeader)
        }

        VStack(spacing: 12) {
          field(icon: "globe") {
            HStack(spacing: 8) {
              TextField("Hub 地址（https://…）", text: $hubURL)
                .textContentType(.URL)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
              if !isDefaultHubURL {
                Button("默认") {
                  hubURL = HubClient.defaultAddress
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(MaisTheme.lavender)
                .buttonStyle(.plain)
                .accessibilityLabel("恢复默认 Hub 地址")
              }
            }
          }
          field(icon: "person") {
            TextField("账号", text: $username)
              .textContentType(.username)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
          }
          field(icon: "lock") {
            SecureField("密码", text: $password)
              .textContentType(.password)
          }
          if let notice = account.notice {
            Text(notice)
              .font(.footnote)
              .foregroundStyle(MaisTheme.error)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          Button {
            Task {
              await account.login(
                address: trimmedHubURL,
                username: username.trimmingCharacters(in: .whitespacesAndNewlines),
                password: password
              )
              if account.identity != nil { password = "" }
            }
          } label: {
            Group {
              if account.busy { ProgressView().tint(.white) }
              else { Text("登录").font(.body.weight(.semibold)) }
            }
            .frame(maxWidth: .infinity, minHeight: 50)
          }
          .buttonStyle(MaisPrimaryButtonStyle())
          .disabled(
            account.busy
            || trimmedHubURL.isEmpty
            || username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || password.isEmpty
          )
          .padding(.top, 6)
        }

      }
      .frame(maxWidth: 420)
      .padding(.horizontal, 24)
      .padding(.top, 52)
      .padding(.bottom, 24)
      .frame(maxWidth: .infinity, alignment: .center)
    }
    .onChange(of: account.hubAddress) { updated in
      hubURL = updated
    }
    .background {
      ZStack(alignment: .topLeading) {
        MaisTheme.canvas
        RadialGradient(colors: [MaisTheme.accent.opacity(0.3), .clear],
                       center: .topLeading, startRadius: 10, endRadius: 330)
      }
      .ignoresSafeArea()
    }
    .scrollDismissesKeyboard(.interactively)
    .toolbar(.hidden, for: .navigationBar)
  }

  private func field<Content: View>(icon: String, @ViewBuilder content: () -> Content) -> some View {
    HStack(spacing: 12) {
      Image(systemName: icon)
        .foregroundStyle(MaisTheme.lavender)
        .frame(width: 22)
        .accessibilityHidden(true)
      content()
        .font(.body)
        .foregroundStyle(MaisTheme.ink)
    }
    .padding(.horizontal, 15)
    .frame(minHeight: 50)
    .maisPanel()
  }
}
