import Foundation

struct NodeClient {
  private struct Nodes: Decodable { let nodes: [HubNode] }
  private struct Sessions: Decodable {
    struct Failure: Decodable { let message: String }
    let items: [NodeSession]
    let errors: [Failure]
  }
  private struct RecentBotsResponse: Decodable {
    let items: [RecentBotRecord]
  }
  private struct JoinedBotsResponse: Decodable {
    let sessions: [JoinedBotSession]
  }
  private struct RPC<Value: Decodable>: Decodable {
    struct Result: Decodable {
      struct Failure: Decodable {
        let code: String
        let message: String
      }
      let ok: Bool
      let value: Value?
      let error: Failure?
    }
    let result: Result
  }

  private struct Typert<Value: Decodable>: Decodable {
    let ok: Bool
    let value: Value?
  }

  struct Projections: Decodable {
    struct Values: Decodable {
      struct Questions: Decodable { let active: [Question] }
      let userQuestions: Questions?
    }
    let values: Values?
  }

  let client: HubClient

  func nodes() async throws -> [HubNode] {
    let result: Nodes = try await client.json("nodes")
    return result.nodes
  }

  func sessions(_ serverId: String) async throws -> [NodeSession] {
    let result: Sessions = try await client.json("sessions", query: [URLQueryItem(name: "serverId", value: serverId)])
    if let error = result.errors.first {
      throw HubFailure(status: 503, code: "sessions_unavailable", message: error.message)
    }
    return result.items.filter { $0.origin != "subagent" && $0.parentSessionId == nil }
  }

  func recentBots() async throws -> [RecentBotRecord] {
    let result: RecentBotsResponse = try await client.json("mais-bot/recent-bots")
    return result.items
  }

  func saveRecentBot(_ record: RecentBotRecord) async throws -> [RecentBotRecord] {
    let result: RecentBotsResponse = try await client.json("mais-bot/recent-bots", method: "PUT", body: record.body)
    return result.items
  }

  func removeRecentBot(serverId: String, sessionId: String) async throws -> [RecentBotRecord] {
    let result: RecentBotsResponse = try await client.json(
      "mais-bot/recent-bots",
      method: "DELETE",
      query: [
        URLQueryItem(name: "serverId", value: serverId),
        URLQueryItem(name: "sessionId", value: sessionId)
      ]
    )
    return result.items
  }

  func clearRecentBots() async throws -> [RecentBotRecord] {
    let result: RecentBotsResponse = try await client.json("mais-bot/recent-bots", method: "DELETE")
    return result.items
  }

  func joinedBots() async throws -> [JoinedBotSession] {
    let result: JoinedBotsResponse = try await client.json("mais-bot/sessions")
    return result.sessions
  }

  func sessionAccess(serverId: String, sessionId: String) async throws -> MaisBotSessionAccess {
    try await client.json(
      "mais-bot/session-access",
      query: [
        URLQueryItem(name: "serverId", value: serverId),
        URLQueryItem(name: "sessionId", value: sessionId)
      ]
    )
  }

  func setSessionMembership(serverId: String, sessionId: String, joined: Bool) async throws -> MaisBotSessionAccess {
    let path = joined ? "mais-bot/session-access" : "mais-bot/session-access/revoke"
    return try await client.json(path, body: ["serverId": serverId, "sessionId": sessionId])
  }

  func history(_ session: NodeSession, before: Int? = nil) async throws -> NodeHistory {
    var payload: [String: Any] = ["maxMessages": 50]
    if let before { payload["beforeSeq"] = before }
    guard let history: NodeHistory = try await rpc(session, method: "session.history", payload: payload) else {
      throw URLError(.cannotParseResponse)
    }
    return history
  }

  func prompt(_ session: NodeSession, content: [[String: Any]], requestId: String) async throws {
    let receipt: HubReceipt? = try await rpc(session, method: "session.prompt", payload: [
      "mode": "queue",
      "content": content,
      "clientTimeZone": TimeZone.current.identifier
    ], requestId: requestId)
    if receipt?.accepted == false {
      throw HubFailure(status: 400, code: "prompt_rejected", message: "会话未接受这条消息。")
    }
  }

  func stop(_ session: NodeSession) async throws {
    let _: HubReceipt? = try await rpc(session, method: "session.cancel")
  }

  func respond(_ session: NodeSession, rpcId: String, kind: String, payload: [String: Any]) async throws -> Bool {
    var arguments = payload
    arguments["sessionId"] = session.sessionId
    let receipt: HubReceipt = try await client.json(path(session.serverId) + "/respond", body: [
      "rpcId": rpcId, "kind": kind, "payload": arguments
    ])
    return receipt.accepted != false
  }

  func continuedQuestion(_ session: NodeSession) async throws -> Question? {
    let result: Typert<Projections> = try await client.json(path(session.serverId) + "/typert", body: [
      "endpoint": "session/projections", "args": ["request": ["sessionId": session.sessionId]]
    ])
    return result.value?.values?.userQuestions?.active.last
  }

  func answerProjected(_ session: NodeSession, callId: String, answers: [Question.Answer]) async throws -> Bool {
    let result: Typert<Bool> = try await client.json(path(session.serverId) + "/typert", body: [
      "endpoint": "userQuestions/answer",
      "args": ["agentId": session.sessionId, "callId": callId, "answer": ["answers": answers.map(\.body)]]
    ])
    return result.ok && result.value == true
  }

  private func path(_ serverId: String) -> String {
    "nodes/" + HubClient.segment(serverId)
  }

  private func rpc<Value: Decodable>(
    _ session: NodeSession, method: String, payload: [String: Any] = [:], requestId: String? = nil
  ) async throws -> Value? {
    var arguments = payload
    arguments["sessionId"] = session.sessionId
    var body: [String: Any] = ["method": method, "payload": arguments]
    if let requestId { body["rpcId"] = requestId }
    let response: RPC<Value> = try await client.json(path(session.serverId) + "/rpc", body: body)
    guard response.result.ok else {
      throw HubFailure(status: 400, code: response.result.error?.code ?? "", message: response.result.error?.message)
    }
    return response.result.value
  }
}
