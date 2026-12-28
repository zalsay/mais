import SwiftUI

private struct MaisTodo: Decodable, Identifiable {
  enum Confirmation: String, Decodable {
    case text
    case askUser = "ask_user"
  }

  let taskId: String
  let title: String
  let details: String
  let updatedAt: Double
  let confirmation: Confirmation

  var id: String { taskId }
  var symbol: String { confirmation == .askUser ? "checklist" : "text.bubble" }
  var actionLabel: String { confirmation == .askUser ? "选择选项" : "文字确认" }
}

private struct TodoList: Decodable {
  let tasks: [MaisTodo]
}

struct TodoView: View {
  let client: HubClient
  let active: Bool
  let expire: () -> Void

  @State private var tasks: [MaisTodo] = []
  @State private var loaded = false
  @State private var error: String?
  @State private var selected: MaisTodo?
  @State private var submitted: [String: Double] = [:]

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 16) {
        HStack(alignment: .bottom) {
          Text("待办").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
          Spacer()
          if !tasks.isEmpty {
            MaisStatus(title: "\(tasks.count) 项待确认", color: MaisTheme.cyan)
          }
        }
        .padding(.bottom, 3)

        if let error {
          VStack(alignment: .leading, spacing: 8) {
            Text(error).foregroundStyle(MaisTheme.muted)
            Button("重试") { Task { await load() } }
          }
          .font(.callout)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(16)
          .maisPanel()
        } else if tasks.isEmpty {
          VStack(spacing: 12) {
            if loaded {
              Image(systemName: "checkmark.circle")
                .font(.title)
                .foregroundStyle(MaisTheme.lavender)
                .accessibilityHidden(true)
              Text("暂无待确认事项").font(.callout).foregroundStyle(MaisTheme.muted)
            } else {
              ProgressView()
            }
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 40)
        }

        ForEach(tasks) { task in
          Button {
            selected = task
          } label: {
            taskCard(task)
          }
          .buttonStyle(.plain)
        }
      }
      .frame(maxWidth: 560)
      .padding(20)
      .frame(maxWidth: .infinity)
    }
    .background(MaisTheme.canvas)
    .refreshable { await load() }
    .task(id: active && selected == nil) {
      var delaySeconds = 20
      while active && selected == nil && !Task.isCancelled {
        let ok = await load()
        delaySeconds = ok ? 20 : min(delaySeconds * 2, 60)
        try? await Task.sleep(for: .seconds(delaySeconds))
      }
    }
    .sheet(item: $selected, onDismiss: { Task { await load() } }) { task in
      TodoDrawer(task: task, client: client, alreadySubmitted: submitted[task.id] == task.updatedAt, expire: expire) {
        submitted[task.id] = task.updatedAt
        selected = nil
      }
      .presentationDragIndicator(.visible)
    }
  }

  private func taskCard(_ task: MaisTodo) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Image(systemName: task.symbol)
          .font(.subheadline.weight(.medium))
          .foregroundStyle(MaisTheme.lavender)
          .frame(width: 36, height: 36)
          .background(MaisTheme.accent.opacity(0.22), in: RoundedRectangle(cornerRadius: 10))
          .accessibilityHidden(true)
        MaisStatus(title: submitted[task.id] == task.updatedAt ? "等待 Bot 更新" : task.actionLabel, color: MaisTheme.lavender)
        Spacer(minLength: 0)
        Image(systemName: "chevron.up")
          .font(.caption.weight(.semibold))
          .foregroundStyle(MaisTheme.muted)
          .accessibilityHidden(true)
      }
      Text(task.title)
        .font(.headline)
        .multilineTextAlignment(.leading)
        .foregroundStyle(MaisTheme.ink)
      if !task.details.isEmpty {
        Text(task.details).font(.subheadline).foregroundStyle(MaisTheme.muted)
          .multilineTextAlignment(.leading).lineLimit(3)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(16)
    .maisPanel(fill: MaisTheme.card)
    .contentShape(Rectangle())
  }

  @discardableResult
  private func load() async -> Bool {
    do {
      let response: TodoList = try await client.json("mais-bot/todos")
      try Task.checkCancellation()
      tasks = response.tasks
      submitted = submitted.filter { id, version in tasks.contains { $0.id == id && $0.updatedAt == version } }
      if let selected, !tasks.contains(where: { $0.id == selected.id }) {
        self.selected = nil
      }
      loaded = true
      error = nil
      return true
    } catch {
      guard !Task.isCancelled else { return false }
      if (error as? HubFailure)?.status == 401 { expire() }
      else if (error as? HubFailure)?.status == 404 { self.error = "当前 Hub 版本尚未启用待办。" }
      else { self.error = error.localizedDescription }
      return false
    }
  }
}

private struct TodoDrawer: View {
  let task: MaisTodo
  let client: HubClient
  let alreadySubmitted: Bool
  let expire: () -> Void
  let didSubmit: () -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var reply = ""
  @State private var question: Question?
  @State private var loading = false
  @State private var sending = false
  @State private var requested = false
  @State private var reloadChoices = 0
  @State private var error: String?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        HStack {
          MaisStatus(title: task.actionLabel, color: MaisTheme.lavender)
          Spacer()
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark").frame(width: 44, height: 44).maisGlassCapsule()
          }
          .buttonStyle(.plain)
          .accessibilityLabel("关闭待办")
        }
        Text(task.title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
        if !task.details.isEmpty {
          Text(task.details).font(.subheadline).foregroundStyle(MaisTheme.muted).textSelection(.enabled)
        }
        if let error { Text(error).font(.footnote).foregroundStyle(MaisTheme.error) }
        if alreadySubmitted {
          MaisStatus(title: "回复已送出，等待 Mais Bot 更新", color: MaisTheme.cyan)
        } else if task.confirmation == .askUser {
          if let question {
            QuestionCard(question: question, disabled: sending) { answers in
              Task { await respond(to: question, answers: answers) }
            }
            .id(question.id)
            Button {
              if question.state == "continued" {
                dismiss()
              } else {
                Task { await respond(to: question, answers: nil) }
              }
            } label: {
              Text("跳过").frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.bordered)
            .disabled(sending || (question.state == "open" && question.eventId == question.callId))
            if question.state == "continued" {
              Text("Bot 已结束等待。你可以补答，也可以稍后处理这条待办。")
                .font(.footnote).foregroundStyle(MaisTheme.muted)
            }
          } else if loading {
            ProgressView("正在准备选项…").frame(maxWidth: .infinity)
          } else {
            Button("重新读取选项") { reloadChoices += 1 }.buttonStyle(.bordered)
          }
        } else {
          TextField("输入你的回复", text: $reply, axis: .vertical)
            .lineLimit(2...5)
            .padding(14)
            .maisPanel()
            .disabled(sending)
          Button {
            Task { await sendReply() }
          } label: {
            Text(sending ? "正在发送…" : "发送回复")
              .font(.subheadline.weight(.semibold))
              .frame(maxWidth: .infinity, minHeight: 48)
          }
          .buttonStyle(MaisPrimaryButtonStyle())
          .disabled(sending || reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
      .padding(22)
    }
    .background(MaisTheme.canvas.ignoresSafeArea())
    .presentationBackground(MaisTheme.canvas)
    .scrollDismissesKeyboard(.interactively)
    .task(id: reloadChoices) {
      if task.confirmation == .askUser && !alreadySubmitted { await choices() }
    }
  }

  private func choices() async {
    guard !loading else { return }
    loading = true
    error = nil
    defer { loading = false }
    do {
      let page: BotPage = try await client.json("mais-bot/chat")
      question = nil
      if let card = page.pendingQuestion {
        guard card.questions.count == 1, card.questions[0].id == task.id else {
          error = "Mais Bot 有另一条问题等待回答，请先处理后再回来。"
          return
        }
        question = card
        loading = false
      } else if !requested {
        guard !page.running else {
          error = "Mais Bot 正在处理其他事项，请稍后再试。"
          return
        }
        let _: HubReceipt = try await client.json("mais-bot/chat/prompt", body: [
          "requestId": UUID().uuidString, "taskId": task.id
        ])
        requested = true
      }
      let bytes = try await client.events()
      defer { bytes.task.cancel() }
      let deadline = Date().addingTimeInterval(45)
      let decoder = JSONDecoder()
      for try await line in bytes.lines {
        try Task.checkCancellation()
        if line.isEmpty { continue }
        let data = Data(line.utf8)
        let event = try decoder.decode(BotEvent.self, from: data)
        if event.type == "snapshot" {
          let card = try decoder.decode(BotPage.self, from: data).pendingQuestion
          if let card, card.questions.count == 1, card.questions[0].id == task.id {
            question = card
            loading = false
          } else {
            question = nil
          }
        }
        if let card = event.question, card.questions.count == 1 && card.questions[0].id == task.id {
          question = card
          loading = false
        }
        if event.type == "question/resolved", let id = event.eventId, let card = question,
           id == card.eventId || id == card.callId {
          question = nil
          dismiss()
          return
        }
        if event.type == "state", event.running == false {
          question = nil
          requested = false
          error = event.error ?? "Mais Bot 结束了这次处理，但未返回这条待办的选项。"
          return
        }
        if question == nil, Date() >= deadline {
          error = "选项还未准备好，可以稍后重新读取。"
          return
        }
      }
      if !Task.isCancelled { error = "选项连接已断开，请重新读取。" }
    } catch { report(error) }
  }

  private func sendReply() async {
    guard !sending else { return }
    sending = true
    error = nil
    defer { sending = false }
    do {
      let _: HubReceipt = try await client.json("mais-bot/chat/prompt", body: [
        "requestId": UUID().uuidString, "taskId": task.id, "text": reply
      ])
      didSubmit()
    } catch { report(error) }
  }

  private func respond(to card: Question, answers: [Question.Answer]?) async {
    guard !sending, let eventId = card.eventId else { return }
    sending = true
    error = nil
    defer { sending = false }
    do {
      var body: [String: Any] = [
        "kind": "question", "eventId": eventId, "taskId": task.id
      ]
      if let answers { body["answers"] = answers.map(\.body) }
      else { body["cancelled"] = true }
      if let callId = card.callId { body["callId"] = callId }
      let _: HubReceipt = try await client.json("mais-bot/chat/respond", body: body)
      if answers == nil { dismiss() }
      else { didSubmit() }
    } catch { report(error) }
  }

  private func report(_ issue: Error) {
    guard !Task.isCancelled else { return }
    if let failure = issue as? HubFailure, failure.status == 401 {
      expire()
    } else if (issue as? HubFailure)?.code == "pending_interaction_not_found" {
      question = nil
      error = issue.localizedDescription
    } else {
      error = issue.localizedDescription
    }
  }
}
