import Foundation
import SwiftUI

@MainActor
final class GroupChatStore: ObservableObject {
  @Published private(set) var group: GroupInfo?
  @Published private(set) var members: [GroupMember] = [] {
    didSet {
      let active = members.filter(\.active)
      activeMembers = active
      membersById = Dictionary(active.map { ($0.memberId, $0) }, uniquingKeysWith: { first, _ in first })
    }
  }
  @Published private(set) var rounds: [GroupRound] = [] {
    didSet {
      roundsById = Dictionary(rounds.map { ($0.roundId, $0) }, uniquingKeysWith: { _, last in last })
    }
  }
  @Published private(set) var calls: [GroupCall] = [] {
    didSet {
      callsById = Dictionary(calls.map { ($0.callId, $0) }, uniquingKeysWith: { _, last in last })
    }
  }
  @Published private(set) var messages: [GroupMessage] = []
  @Published private(set) var activeMembers: [GroupMember] = []
  @Published private(set) var callsById: [String: GroupCall] = [:]
  @Published private(set) var membersById: [String: GroupMember] = [:]
  @Published private(set) var roundsById: [String: GroupRound] = [:]

  @Published private(set) var hasMoreMessages = false
  @Published private(set) var nextBeforeSeq: Int?
  @Published private(set) var lastEventId = 0
  @Published private(set) var loadingGroup = true
  @Published private(set) var loadingOlder = false
  @Published private(set) var sending = false
  @Published private(set) var connected = false
  @Published var error: String?
  @Published private(set) var unreadCount = 0
  @Published private(set) var retryID = 0
  @Published private(set) var busyRoundIDs: Set<String> = []
  @Published private(set) var busyCallIDs: Set<String> = []

  let groupId: String
  private let api: GroupChatClient
  private let onGroupChanged: () -> Void
  private let expire: () -> Void
  private var streamEpoch = UUID()

  init(
    groupId: String,
    client: HubClient,
    onGroupChanged: @escaping () -> Void = {},
    expire: @escaping () -> Void
  ) {
    self.groupId = groupId
    self.api = GroupChatClient(client: client)
    self.onGroupChanged = onGroupChanged
    self.expire = expire
  }

  var activeRound: GroupRound? {
    rounds.last { GroupChatLabels.isActiveRound($0.status) }
  }

  var queuedRounds: [GroupRound] {
    rounds.filter { $0.status == "queued" }
  }

  var headerProgress: (round: GroupRound, replied: Int, total: Int)? {
    guard let round = activeRound ?? rounds.last else { return nil }
    let roundCalls = calls.filter { $0.roundId == round.roundId }
    return (round, roundCalls.reduce(0) { $0 + ($1.status == "replied" ? 1 : 0) }, roundCalls.count)
  }

  var progressCardRound: GroupRound? {
    if let progress = headerProgress, progress.total > 0 { return progress.round }
    if let withCalls = rounds.last(where: { round in calls.contains { $0.roundId == round.roundId } }) {
      return withCalls
    }
    return headerProgress?.round
  }

  var progressCardCalls: [GroupCall] {
    guard let round = progressCardRound else { return [] }
    return calls.filter { $0.roundId == round.roundId }
  }

  var interventionRound: GroupRound? {
    if let active = activeRound, active.status == "planning" || active.status == "collecting" {
      return active
    }
    return rounds.last { round in
      (round.hasLateReplies && ["completed", "ended", "failed"].contains(round.status)) || round.status == "failed"
    }
  }

  var lateReplyRound: GroupRound? {
    guard let round = interventionRound,
          round.hasLateReplies,
          round.status != "planning",
          round.status != "collecting",
          round.status != "failed" else {
      return nil
    }
    return round
  }

  func latestSummaryVersion(for roundId: String?) -> Int {
    guard let roundId else { return 1 }
    return roundsById[roundId]?.summaryVersion ?? 1
  }

  func markRead() {
    if unreadCount != 0 { unreadCount = 0 }
  }

  func retry() {
    error = nil
    retryID += 1
  }

  func follow() async {
    let epoch = UUID()
    streamEpoch = epoch
    error = nil
    if group == nil || messages.isEmpty {
      loadingGroup = true
    }
    defer {
      if streamEpoch == epoch {
        connected = false
        loadingGroup = false
      }
    }

    do {
      let snap = try await api.snapshot(groupId: groupId)
      guard !Task.isCancelled, streamEpoch == epoch else { return }
      applyFullSnapshot(snap)
      loadingGroup = false
      onGroupChanged()
    } catch {
      guard !Task.isCancelled, streamEpoch == epoch else { return }
      loadingGroup = false
      report(error)
      return
    }

    var delaySeconds = 1
    let decoder = JSONDecoder()
    while !Task.isCancelled && streamEpoch == epoch {
      var needReset = false
      do {
        let bytes = try await api.events(groupId: groupId, after: lastEventId)
        guard !Task.isCancelled, streamEpoch == epoch else { return }
        connected = true
        delaySeconds = 1
        for try await line in bytes.lines {
          try Task.checkCancellation()
          guard streamEpoch == epoch else { return }
          if line.isEmpty { continue }
          guard let event = try? decoder.decode(GroupStreamEvent.self, from: Data(line.utf8)) else { continue }
          if event.type == "heartbeat" { continue }
          if event.type == "reset" {
            needReset = true
            break
          }
          if event.seq <= lastEventId { continue }
          apply(event)
          lastEventId = event.seq
        }
      } catch {
        guard !Task.isCancelled, streamEpoch == epoch else { return }
        if (error as? HubFailure)?.status == 401 {
          expire()
          return
        }
        if !needReset {
          self.error = error.localizedDescription
        }
      }
      connected = false
      guard !Task.isCancelled, streamEpoch == epoch else { return }

      if needReset {
        do {
          let snap = try await api.snapshot(groupId: groupId)
          guard !Task.isCancelled, streamEpoch == epoch else { return }
          mergeSnapshot(snap)
          error = nil
          delaySeconds = 1
          continue
        } catch {
          guard !Task.isCancelled, streamEpoch == epoch else { return }
          if (error as? HubFailure)?.status == 401 {
            expire()
            return
          }
        }
      }

      try? await Task.sleep(for: .seconds(delaySeconds))
      delaySeconds = min(delaySeconds * 2, 15)
    }
  }

  func refreshSnapshot() async {
    do {
      let snap = try await api.snapshot(groupId: groupId)
      try Task.checkCancellation()
      mergeSnapshot(snap)
      error = nil
      onGroupChanged()
    } catch {
      report(error)
    }
  }

  @discardableResult
  func loadOlder() async -> Bool {
    guard let before = nextBeforeSeq, !loadingOlder, hasMoreMessages else { return false }
    loadingOlder = true
    defer { loadingOlder = false }
    do {
      let page = try await api.messages(groupId: groupId, beforeSeq: before)
      try Task.checkCancellation()
      let previousCount = messages.count
      messages = Self.mergeMessages(page.items, messages)
      hasMoreMessages = page.hasMore
      nextBeforeSeq = page.nextBeforeSeq
      return messages.count > previousCount || !page.items.isEmpty
    } catch {
      report(error)
      return false
    }
  }

  func sendMessage(
    text: String,
    scopeKind: GroupScopeKind,
    memberIds: [String],
    quoteMessageIds: [String],
    append: Bool
  ) async -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !sending else { return false }
    sending = true
    error = nil
    defer { sending = false }

    let clientMessageId = "gcm_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
    do {
      let result = try await api.postMessage(
        groupId: groupId,
        clientMessageId: clientMessageId,
        text: trimmed,
        scopeKind: scopeKind,
        memberIds: memberIds,
        quoteMessageIds: quoteMessageIds,
        append: append
      )
      if let round = result.round {
        rounds = Self.upsertRounds(rounds, [round])
      }
      if let message = result.message {
        messages = Self.mergeMessages(messages, [message])
      }
      await syncLatestMessages()
      onGroupChanged()
      return true
    } catch {
      report(error)
      return false
    }
  }

  func roundAction(_ roundId: String, action: String) async {
    guard !busyRoundIDs.contains(roundId) else { return }
    busyRoundIDs.insert(roundId)
    error = nil
    defer { busyRoundIDs.remove(roundId) }
    do {
      let result = try await api.roundAction(groupId: groupId, roundId: roundId, action: action)
      if let round = result.round {
        rounds = Self.upsertRounds(rounds, [round])
      }
      onGroupChanged()
    } catch {
      report(error)
    }
  }

  func refreshCall(_ callId: String) async {
    guard !busyCallIDs.contains(callId) else { return }
    busyCallIDs.insert(callId)
    defer { busyCallIDs.remove(callId) }
    do {
      let updated = try await api.refreshCall(groupId: groupId, callId: callId)
      calls = Self.upsertCalls(calls, [updated])
    } catch {
      report(error)
    }
  }

  func continueWaitCall(_ callId: String) async {
    guard !busyCallIDs.contains(callId) else { return }
    busyCallIDs.insert(callId)
    defer { busyCallIDs.remove(callId) }
    do {
      let result = try await api.continueWaitCall(groupId: groupId, callId: callId)
      if let updated = result.call {
        calls = Self.upsertCalls(calls, [updated])
      }
    } catch {
      report(error)
    }
  }

  func renameGroup(_ name: String) async throws {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 60 else { return }
    let result = try await api.patchGroup(groupId: groupId, name: trimmed)
    group = result.group
    members = result.members
    onGroupChanged()
  }

  func togglePin() async {
    guard let current = group else { return }
    do {
      let result = try await api.patchGroup(groupId: groupId, pinned: !current.pinned)
      group = result.group
      members = result.members
      onGroupChanged()
    } catch {
      report(error)
    }
  }

  func addMembers(_ items: [GroupMemberDraft]) async throws {
    guard !items.isEmpty else { return }
    let updated = try await api.addMembers(groupId: groupId, members: items)
    members = updated
    onGroupChanged()
  }

  func removeMember(_ memberId: String) async throws {
    let result = try await api.removeMember(groupId: groupId, memberId: memberId)
    members = result.members
    calls = Self.upsertCalls(calls, result.calls)
    onGroupChanged()
  }

  private func syncLatestMessages() async {
    do {
      let page = try await api.messages(groupId: groupId)
      messages = Self.mergeMessages(messages, page.items)
    } catch {
      // Stream will catch up.
    }
  }

  private func applyFullSnapshot(_ snap: GroupSnapshot) {
    group = snap.group
    members = snap.members
    rounds = Self.upsertRounds([], snap.rounds)
    calls = Self.upsertCalls([], snap.calls)
    messages = Self.mergeMessages([], snap.messages)
    hasMoreMessages = snap.hasMoreMessages
    nextBeforeSeq = snap.nextBeforeSeq
    lastEventId = snap.lastEventId
  }

  private func mergeSnapshot(_ snap: GroupSnapshot) {
    group = snap.group
    members = snap.members
    rounds = Self.upsertRounds(rounds, snap.rounds)
    calls = Self.upsertCalls(calls, snap.calls)
    messages = Self.mergeMessages(messages, snap.messages)
    if messages.count == snap.messages.count {
      hasMoreMessages = snap.hasMoreMessages
      nextBeforeSeq = snap.nextBeforeSeq
    }
    lastEventId = max(lastEventId, snap.lastEventId)
  }

  private func apply(_ event: GroupStreamEvent) {
    switch event.type {
    case "group":
      if let nextGroup = event.group, nextGroup.groupId == groupId {
        group = nextGroup
        if let nextMembers = event.members {
          members = nextMembers
        }
        onGroupChanged()
      }
    case "round":
      if let nextRound = event.round {
        rounds = Self.upsertRounds(rounds, [nextRound])
        onGroupChanged()
      }
    case "call":
      if let nextCall = event.call {
        calls = Self.upsertCalls(calls, [nextCall])
        if nextCall.status != "replied" {
          onGroupChanged()
        }
      }
    case "message":
      if let nextMessage = event.message, nextMessage.groupId == groupId {
        let alreadyExists = messages.contains { $0.id == nextMessage.id }
        messages = Self.mergeMessages(messages, [nextMessage])
        if !alreadyExists && nextMessage.authorKind != "user" {
          unreadCount += 1
        }
      }
    default:
      break
    }
  }

  private func report(_ error: Error) {
    if (error as? HubFailure)?.status == 401 {
      expire()
    } else if !Task.isCancelled {
      self.error = error.localizedDescription
    }
  }

  static func mergeMessages(_ current: [GroupMessage], _ incoming: [GroupMessage]) -> [GroupMessage] {
    var byID: [String: GroupMessage] = [:]
    byID.reserveCapacity(current.count + incoming.count)
    for message in current { byID[message.id] = message }
    for message in incoming where byID[message.id] == nil { byID[message.id] = message }
    return byID.values.sorted { $0.seq < $1.seq }
  }

  static func upsertCalls(_ current: [GroupCall], _ incoming: [GroupCall]) -> [GroupCall] {
    guard !incoming.isEmpty else { return current }
    var byID: [String: GroupCall] = [:]
    for call in incoming { byID[call.callId] = call }
    var result = current.map { byID[$0.callId] ?? $0 }
    let existing = Set(current.map(\.callId))
    for call in incoming where !existing.contains(call.callId) {
      result.append(call)
    }
    return result
  }

  static func upsertRounds(_ current: [GroupRound], _ incoming: [GroupRound]) -> [GroupRound] {
    guard !incoming.isEmpty else { return current }
    var byID: [String: GroupRound] = [:]
    for round in incoming { byID[round.roundId] = round }
    var result = current.map { byID[$0.roundId] ?? $0 }
    let existing = Set(current.map(\.roundId))
    for round in incoming where !existing.contains(round.roundId) {
      result.append(round)
    }
    return result
  }
}
