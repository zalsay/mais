import ExpoModulesCore
import SwiftUI
import UIKit
import UserNotifications

@MainActor
final class MaisPushNotifications: ObservableObject {
  enum Registration: Hashable {
    case disabled
    case ready(String)
  }

  enum Destination: String {
    case chat, todos
  }

  static let shared = MaisPushNotifications()
  static let enabled = Bundle.main.object(forInfoDictionaryKey: "MaisAPNSEnvironment") as? String != nil

  @Published private(set) var registration: Registration?
  @Published var destination: Destination?

  private let installationID: String = {
    let key = "mais.push.installation"
    if let saved = UserDefaults.standard.string(forKey: key) { return saved }
    let id = UUID().uuidString
    UserDefaults.standard.set(id, forKey: key)
    return id
  }()

  func register() async {
    guard Self.enabled else { return }
    let center = UNUserNotificationCenter.current()
    let settings = await center.notificationSettings()
    let allowed: Bool
    switch settings.authorizationStatus {
    case .notDetermined:
      allowed = (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
    case .authorized, .provisional, .ephemeral:
      allowed = true
    default:
      allowed = false
    }
    guard !Task.isCancelled else { return }
    if allowed {
      UIApplication.shared.registerForRemoteNotifications()
    } else {
      registration = .disabled
    }
  }

  func didRegister(_ deviceToken: Data) {
    registration = .ready(deviceToken.map { String(format: "%02x", $0) }.joined())
  }

  func sync(_ registration: Registration, to client: HubClient) async {
    let token: Any
    switch registration {
    case .disabled: token = NSNull()
    case .ready(let value): token = value
    }
    do {
      let _: HubReceipt = try await client.json("mais-bot/ios-push", body: [
        "installationId": installationID,
        "deviceToken": token,
      ])
    } catch {
      if !Task.isCancelled { NSLog("Mais could not update iOS notification registration") }
    }
  }
}

public final class MaisPushAppDelegateSubscriber: ExpoAppDelegateSubscriber, UNUserNotificationCenterDelegate {
  public func subscriberDidRegister() {
    if MaisPushNotifications.enabled {
      UNUserNotificationCenter.current().delegate = self
    }
  }

  public func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    MaisPushNotifications.shared.didRegister(deviceToken)
  }

  public func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    NSLog("Mais could not register with APNs: %@", (error as NSError).domain)
  }

  public nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    [.banner, .list, .sound]
  }

  public nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
  ) async {
    guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
          let rawDestination = response.notification.request.content.userInfo["destination"] as? String,
          let destination = MaisPushNotifications.Destination(rawValue: rawDestination) else { return }
    await MainActor.run { MaisPushNotifications.shared.destination = destination }
  }
}
