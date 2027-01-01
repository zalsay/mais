import CryptoKit
import Foundation
import ImageIO
import UIKit

struct HubFailure: LocalizedError {
  let status: Int
  let code: String
  let message: String?

  var errorDescription: String? { message ?? "Hub 请求失败（\(status)）" }
}

struct HubAccount: Decodable {
  let username: String
  let displayName: String?
}

struct HubClient {
  private struct NativeRoute: Decodable { let url: String? }
  private struct NativeSession: Decodable { let sessionId: String }
  private struct NativePromptResult: Decodable {
    struct Outcome: Decodable {
      struct Failure: Decodable { let message: String? }
      let ok: Bool
      let value: HubReceipt?
      let error: Failure?
    }
    let rpcId: String
    let result: Outcome
  }

  private struct Problem: Decodable {
    let error: String
    let message: String?
  }

  private struct Login: Decodable {
    let token: String
    let user: HubAccount
  }

  private struct Status: Decodable {
    let user: HubAccount?
  }

  private final class RedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
      _ session: URLSession,
      task: URLSessionTask,
      willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest,
      completionHandler: @escaping (URLRequest?) -> Void
    ) {
      completionHandler(nil)
    }
  }

  private static let network: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.timeoutIntervalForRequest = 65
    return URLSession(configuration: config, delegate: RedirectDelegate(), delegateQueue: nil)
  }()

  private static let streamingNetwork: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.timeoutIntervalForRequest = 3_600
    config.timeoutIntervalForResource = 86_400
    return URLSession(configuration: config, delegate: RedirectDelegate(), delegateQueue: nil)
  }()

  static let defaultAddress = "https://i.meetlife.com.cn:3000/mais-api/"
  let baseURL: URL
  var cookie: String?

  init(address: String, cookie: String? = nil) throws {
    guard var components = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
          components.scheme?.lowercased() == "https", let host = components.host, !host.isEmpty,
          components.user == nil, components.password == nil,
          components.query == nil, components.fragment == nil else {
      throw HubFailure(status: 0, code: "invalid_address", message: "请输入完整的 HTTPS Hub 地址。")
    }
    components.scheme = "https"
    while components.percentEncodedPath.last == "/" {
      components.percentEncodedPath.removeLast()
    }
    guard let url = components.url else { throw URLError(.badURL) }
    baseURL = url
    self.cookie = cookie
  }

  static func segment(_ identifier: String) -> String {
    identifier.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_~")))
      ?? identifier
  }

  private func request(
    _ path: String, method: String? = nil, query: [URLQueryItem] = [], body: [String: Any]? = nil, atOrigin: Bool = false
  ) throws -> URLRequest {
    guard var url = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else { throw URLError(.badURL) }
    url.percentEncodedPath = atOrigin ? path : url.percentEncodedPath + "/api/" + path
    if !query.isEmpty { url.queryItems = query }
    guard let target = url.url else { throw URLError(.badURL) }
    var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData)
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let cookie { request.setValue("dsh_hub_session=\(cookie)", forHTTPHeaderField: "Cookie") }
    if let body {
      request.httpMethod = method ?? "POST"
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    } else if let method {
      request.httpMethod = method
    }
    return request
  }

  private func check(_ response: URLResponse, data: Data? = nil) throws {
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    guard (200..<300).contains(http.statusCode) else {
      let problem = data.flatMap { try? JSONDecoder().decode(Problem.self, from: $0) }
      throw HubFailure(status: http.statusCode, code: problem?.error ?? "", message: problem?.message)
    }
  }

  func json<Value: Decodable>(
    _ path: String, method: String? = nil, query: [URLQueryItem] = [], body: [String: Any]? = nil
  ) async throws -> Value {
    let (data, response) = try await Self.network.data(for: request(path, method: method, query: query, body: body))
    try check(response, data: data)
    return try JSONDecoder().decode(Value.self, from: data)
  }

  func login(username: String, password: String) async throws -> (HubAccount, String) {
    let login = try request("auth/login", body: ["username": username, "password": password])
    let (data, response) = try await Self.network.data(for: login)
    try check(response, data: data)
    let account = try JSONDecoder().decode(Login.self, from: data)
    let header = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie")
    let cookies = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header ?? ""], for: baseURL)
    guard let cookie = cookies.first(where: { $0.name == "dsh_hub_session" }),
          cookie.value.removingPercentEncoding == account.token else {
      throw HubFailure(status: 0, code: "invalid_session", message: "Hub 未返回有效登录会话。")
    }
    return (account.user, cookie.value)
  }

  func status() async throws -> HubAccount? {
    let result: Status = try await json("auth/status")
    return result.user
  }

  func image(
    _ attachment: MessageAttachment, nodeSession: NodeSession?
  ) async throws -> Data {
    if let data = attachment.imageData { return data }
    if let base64 = attachment.base64Data {
      return try await Task.detached(priority: .userInitiated) {
        guard let decoded = Data(base64Encoded: base64) else { throw URLError(.cannotDecodeContentData) }
        return decoded
      }.value
    }

    let imageRequest: URLRequest
    if let nodeSession, attachment.nodeReference != nil || attachment.nodePath != nil {
      var query = [URLQueryItem(name: "sessionId", value: nodeSession.sessionId)]
      if let ref = attachment.nodeReference {
        query += [
          URLQueryItem(name: "attachmentId", value: ref.attachmentId),
          URLQueryItem(name: "mediaType", value: ref.mediaType),
          URLQueryItem(name: "bytes", value: String(ref.bytes)),
          URLQueryItem(name: "width", value: String(ref.width)),
          URLQueryItem(name: "height", value: String(ref.height))
        ]
        if let name = ref.name { query.append(URLQueryItem(name: "name", value: name)) }
      } else if let path = attachment.nodePath {
        query.append(URLQueryItem(name: "path", value: path))
      }
      imageRequest = try request("nodes/\(Self.segment(nodeSession.serverId))/media", query: query)
    } else if let preview = attachment.previewUrl {
      if preview.hasPrefix("data:image/"), let comma = preview.firstIndex(of: ","),
         preview[..<comma].hasSuffix(";base64") {
        let encoded = String(preview[preview.index(after: comma)...])
        return try await Task.detached(priority: .userInitiated) {
          guard let data = Data(base64Encoded: encoded) else { throw URLError(.cannotDecodeContentData) }
          return data
        }.value
      }
      guard let source = URLComponents(string: preview) else { throw URLError(.badURL) }
      if nodeSession == nil, source.scheme == nil, source.host == nil,
         source.percentEncodedPath == "/api/mais-bot/chat/media" {
        imageRequest = try request("mais-bot/chat/media", query: source.queryItems ?? [])
      } else if source.scheme == "https", source.user == nil, source.password == nil, let url = source.url {
        imageRequest = URLRequest(url: url)
      } else {
        throw URLError(.badURL)
      }
    } else {
      throw URLError(.resourceUnavailable)
    }

    var request = imageRequest
    request.setValue("image/*", forHTTPHeaderField: "Accept")
    let cacheKey = cookie.flatMap { session in
      request.url.map { HistoryImageCache.key(url: $0, session: session) }
    }
    if let cacheKey, let data = await HistoryImageCache.shared.load(cacheKey) {
      return data
    }
    let (data, response) = try await Self.network.data(for: request)
    try check(response)
    guard response.mimeType?.hasPrefix("image/") == true else { throw URLError(.cannotDecodeContentData) }
    if let cacheKey, let response = response as? HTTPURLResponse {
      await HistoryImageCache.shared.store(data, key: cacheKey, response: response)
    }
    return data
  }

  static func decodeThumbnail(from data: Data, maxPixelSize: Int) -> UIImage? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: max(1, maxPixelSize)
    ]
    if let source = CGImageSourceCreateWithData(data as CFData, nil),
       let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
      return UIImage(cgImage: cgImage)
    }
    return UIImage(data: data)
  }

  func decodedImage(
    _ attachment: MessageAttachment, nodeSession: NodeSession?, maxPixelSize: Int
  ) async throws -> UIImage {
    let cacheKey: String? = attachment.imageKey.map { imageKey in
      [
        cookie ?? "",
        nodeSession?.serverId ?? "",
        nodeSession?.sessionId ?? "",
        imageKey,
        String(maxPixelSize)
      ].joined(separator: "|")
    }
    if let cacheKey, let cached = DecodedImageCache.shared.image(forKey: cacheKey) {
      return cached
    }
    let data = try await image(attachment, nodeSession: nodeSession)
    try Task.checkCancellation()
    let decoded = try await Task.detached(priority: .userInitiated) {
      guard let image = Self.decodeThumbnail(from: data, maxPixelSize: maxPixelSize) else {
        throw URLError(.cannotDecodeContentData)
      }
      return image
    }.value
    if let cacheKey {
      DecodedImageCache.shared.store(decoded, forKey: cacheKey)
    }
    return decoded
  }

  func sendNativeAttachments(requestId: String, content: [[String: Any]]) async throws {
    let route: NativeRoute = try await json("mais-bot/native-web")
    guard let path = route.url, path.range(of: #"^/mais-dsh/[A-Za-z0-9_-]{8,80}/\z"#, options: .regularExpression) != nil,
          let routeId = path.split(separator: "/").last else {
      throw HubFailure(status: 404, code: "native_web_unassigned", message: "当前账号没有可发送附件的主 Bot 会话。")
    }
    let session: NativeSession = try await json("mais-bot/native-web/session", query: [
      URLQueryItem(name: "routeId", value: String(routeId))
    ])
    let method = "session/prompt"
    let request = try request(path + "api/" + method, body: [
      "type": "client-request", "rpcId": requestId, "method": method,
      "payload": ["args": ["request": [
        "sessionId": session.sessionId, "requestId": requestId, "mode": "steer", "content": content
      ]]]
    ], atOrigin: true)
    let (data, response) = try await Self.network.data(for: request)
    try check(response, data: data)
    let result = try JSONDecoder().decode(NativePromptResult.self, from: data)
    guard result.rpcId == requestId else { throw URLError(.cannotParseResponse) }
    guard result.result.ok, result.result.value?.accepted == true else {
      throw HubFailure(status: 400, code: "native_attachment_rejected",
                       message: result.result.error?.message ?? "主 Bot 未接受这条附件消息。")
    }
  }

  func ndjson(_ path: String, query: [URLQueryItem] = []) async throws -> URLSession.AsyncBytes {
    var request = try request(path, query: query)
    request.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
    let (bytes, response) = try await Self.streamingNetwork.bytes(for: request)
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      var errorData = Data()
      for try await byte in bytes {
        errorData.append(byte)
        if errorData.count >= 4_096 { break }
      }
      try check(response, data: errorData)
    } else {
      try check(response)
    }
    guard response.mimeType == "application/x-ndjson" else { throw URLError(.cannotParseResponse) }
    return bytes
  }

  func events() async throws -> URLSession.AsyncBytes {
    try await ndjson("mais-bot/chat/events")
  }

  func socket() throws -> URLSessionWebSocketTask {
    var request = try request("events")
    guard let url = request.url, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      throw URLError(.badURL)
    }
    components.scheme = "wss"
    guard let target = components.url else { throw URLError(.badURL) }
    request.url = target
    return Self.streamingNetwork.webSocketTask(with: request)
  }
}

private final class DecodedImageCache: @unchecked Sendable {
  static let shared = DecodedImageCache()

  private let cache = NSCache<NSString, UIImage>()

  private init() {
    cache.countLimit = 80
    cache.totalCostLimit = 32 * 1_024 * 1_024
  }

  func image(forKey key: String) -> UIImage? {
    cache.object(forKey: key as NSString)
  }

  func store(_ image: UIImage, forKey key: String) {
    let cost: Int
    if let cgImage = image.cgImage {
      cost = cgImage.bytesPerRow * cgImage.height
    } else {
      let size = image.size
      cost = max(1, Int(size.width * size.height * 4))
    }
    cache.setObject(image, forKey: key as NSString, cost: cost)
  }
}

private actor HistoryImageCache {
  static let shared = HistoryImageCache(directory: URL.cachesDirectory.appending(path: "MaisHistoryImages"))

  let directory: URL
  private let byteLimit = 64 * 1_024 * 1_024
  private let pruneThreshold = 2 * 1_024 * 1_024
  private var bytesSincePrune = 0
  private var prunedOnce = false
  private let files = FileManager.default

  init(directory: URL) { self.directory = directory }

  static func key(url: URL, session: String) -> String {
    SHA256.hash(data: Data("\(session)\n\(url.absoluteString)".utf8))
      .map { String(format: "%02x", $0) }.joined()
  }

  func load(_ key: String) -> Data? {
    let file = directory.appending(path: key)
    guard let expiry = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else {
      return nil
    }
    guard expiry > Date() else {
      try? files.removeItem(at: file)
      return nil
    }
    return try? Data(contentsOf: file)
  }

  func store(_ data: Data, key: String, response: HTTPURLResponse) {
    let directives = (response.value(forHTTPHeaderField: "Cache-Control") ?? "").lowercased()
      .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    let maxAge = directives.first(where: { $0.hasPrefix("max-age=") }).flatMap { Int($0.dropFirst(8)) }
    let age = Int(response.value(forHTTPHeaderField: "Age") ?? "") ?? 0
    guard !directives.contains("no-store"), !directives.contains("no-cache"),
          let maxAge, maxAge > max(age, 0), data.count <= byteLimit,
          let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0 else { return }

    let file = directory.appending(path: key)
    let expiry = Date().addingTimeInterval(TimeInterval(maxAge - max(age, 0)))
    do {
      try files.createDirectory(at: directory, withIntermediateDirectories: true)
      try data.write(to: file, options: [.atomic, .completeFileProtection])
      // Use the file timestamp as the expiry so the cache needs no separate index.
      try files.setAttributes([.modificationDate: expiry], ofItemAtPath: file.path)
      bytesSincePrune += data.count
      if !prunedOnce || bytesSincePrune >= pruneThreshold {
        prune()
        prunedOnce = true
        bytesSincePrune = 0
      }
    } catch {
      try? files.removeItem(at: file)
    }
  }

  private func prune() {
    let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey]
    guard let contents = try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys)) else { return }
    let entries = contents.compactMap { file -> (file: URL, size: Int, expiry: Date)? in
      guard let values = try? file.resourceValues(forKeys: keys),
            let size = values.fileSize, let expiry = values.contentModificationDate else { return nil }
      return (file, size, expiry)
    }
    var total = entries.reduce(0) { $0 + $1.size }
    let now = Date()
    for entry in entries.sorted(by: { $0.expiry < $1.expiry }) {
      if total <= byteLimit && entry.expiry > now { break }
      if (try? files.removeItem(at: entry.file)) != nil { total -= entry.size }
    }
  }
}

struct HubReceipt: Decodable {
  let accepted: Bool?
}
