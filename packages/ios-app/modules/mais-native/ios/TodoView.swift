import SwiftUI

struct MaisTodo: Decodable, Identifiable, Equatable {
  enum Confirmation: String, Decodable, Equatable {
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

@MainActor
final class TodoStore: ObservableObject {
  @Published private(set) var tasks: [MaisTodo] = []
  @Published private(set) var loaded = false
  @Published private(set) var error: String?
  @Published var submitted: [String: Double] = [:]

  private let client: HubClient
  private let expire: () -> Void

  init(client: HubClient, expire: @escaping () -> Void) {
    self.client = client
    self.expire = expire
  }

  func markSubmitted(_ task: MaisTodo) {
    submitted[task.id] = task.updatedAt
  }

  func poll(active: Bool, paused: Bool) async {
    guard active && !paused else { return }
    var delaySeconds = 20
    while active && !paused && !Task.isCancelled {
      let ok = await load()
      delaySeconds = ok ? 20 : min(delaySeconds * 2, 60)
      try? await Task.sleep(for: .seconds(delaySeconds))
    }
  }

  @discardableResult
  func load() async -> Bool {
    do {
      let response: TodoList = try await client.json("mais-bot/todos")
      try Task.checkCancellation()
      tasks = response.tasks
      submitted = submitted.filter { id, version in tasks.contains { $0.id == id && $0.updatedAt == version } }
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

struct TodoView: View {
  private enum TodoFilter: CaseIterable {
    case all
    case choices
    case text

    var title: String {
      switch self {
      case .all: "全部"
      case .choices: "选择选项"
      case .text: "文字确认"
      }
    }
  }

  @ObservedObject var store: TodoStore
  let client: HubClient
  let active: Bool
  let expire: () -> Void

  @State private var filter: TodoFilter = .all
  @State private var selected: MaisTodo?

  private var filteredTasks: [MaisTodo] {
    switch filter {
    case .all: store.tasks
    case .choices: store.tasks.filter { $0.confirmation == .askUser }
    case .text: store.tasks.filter { $0.confirmation == .text }
    }
  }

  private func count(for filter: TodoFilter) -> Int {
    switch filter {
    case .all: store.tasks.count
    case .choices: store.tasks.filter { $0.confirmation == .askUser }.count
    case .text: store.tasks.filter { $0.confirmation == .text }.count
    }
  }

  var body: some View {
    let items = filteredTasks
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        header
          .padding(.horizontal, 18)
          .padding(.top, 18)
          .padding(.bottom, 14)

        filterBar
          .padding(.bottom, 16)

        if let error = store.error {
          HStack(spacing: 12) {
            Image(systemName: "exclamationmark.triangle")
              .foregroundStyle(MaisTheme.amber)
            Text(error)
              .font(.system(size: 13.5))
              .foregroundStyle(MaisTheme.ink2)
            Spacer(minLength: 8)
            Button("重试") { Task { await store.load() } }
              .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
          }
          .padding(14)
          .maisCard(radius: 14)
          .padding(.horizontal, 18)
          .padding(.bottom, 12)
        } else if store.tasks.isEmpty {
          emptyState(title: "暂无待确认事项", subtitle: "需要你决定或回复的事项会汇总在这里")
        } else {
          HStack(spacing: 7) {
            Circle()
              .fill(MaisTheme.lavender)
              .frame(width: 6, height: 6)
            Text("需要确认")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(MaisTheme.ink2)
            Text("\(items.count)")
              .font(.system(size: 12.5, weight: .medium).monospacedDigit())
              .foregroundStyle(MaisTheme.ink3)
            Spacer()
          }
          .padding(.horizontal, 18)
          .padding(.bottom, 6)

          if items.isEmpty {
            emptyState(title: "此筛选下暂无待办", subtitle: "切换到「全部」查看其他待确认事项")
          } else {
            VStack(alignment: .leading, spacing: 0) {
              ForEach(Array(items.enumerated()), id: \.element.id) { index, task in
                if index > 0 {
                  MaisHairline().padding(.leading, 64)
                }
                Button {
                  selected = task
                } label: {
                  taskRow(task)
                }
                .buttonStyle(TodoRowPressStyle())
              }
            }
          }
        }
      }
      .frame(maxWidth: 580)
      .padding(.bottom, 100)
      .frame(maxWidth: .infinity)
    }
    .background(MaisTheme.canvas)
    .refreshable { await store.load() }
    .onChange(of: store.tasks) { updated in
      if let current = selected, !updated.contains(where: { $0.id == current.id }) {
        selected = nil
      }
    }
    .sheet(item: $selected, onDismiss: { Task { await store.load() } }) { task in
      TodoDrawer(
        task: task,
        client: client,
        alreadySubmitted: store.submitted[task.id] == task.updatedAt,
        expire: expire
      ) {
        store.markSubmitted(task)
        selected = nil
      }
      .presentationDragIndicator(.visible)
    }
  }

  private var header: some View {
    HStack(alignment: .center, spacing: 10) {
      Text("待办")
        .font(.system(size: 28, weight: .bold))
        .tracking(-0.5)
        .foregroundStyle(MaisTheme.ink)
        .accessibilityAddTraits(.isHeader)
      Spacer()
      if !store.tasks.isEmpty {
        MaisPill(
          title: "\(store.tasks.count) 项待确认",
          color: MaisTheme.lavender,
          tint: MaisTheme.accentTint
        )
      }
    }
  }

  private var filterBar: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(TodoFilter.allCases, id: \.self) { option in
          MaisFilterChip(
            title: option.title,
            count: option == .all && store.tasks.isEmpty ? nil : count(for: option),
            selected: filter == option
          ) {
            filter = option
          }
        }
      }
      .padding(.horizontal, 18)
    }
  }

  @ViewBuilder
  private func emptyState(title: String, subtitle: String) -> some View {
    VStack(spacing: 12) {
      if store.loaded {
        MaisIconTile(
          size: 48,
          radius: 14,
          symbol: "checkmark.circle",
          tint: MaisTheme.lavender,
          fill: MaisTheme.accentTint
        )
        Text(title)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(MaisTheme.ink)
        Text(subtitle)
          .font(.system(size: 13.5))
          .foregroundStyle(MaisTheme.ink3)
          .multilineTextAlignment(.center)
      } else {
        ProgressView().tint(MaisTheme.lavender)
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 64)
    .padding(.horizontal, 24)
  }

  private func taskRow(_ task: MaisTodo) -> some View {
    let isSubmitted = store.submitted[task.id] == task.updatedAt
    let tint = isSubmitted ? MaisTheme.cyan : (task.confirmation == .askUser ? MaisTheme.lavender : MaisTheme.ink2)
    let tileFill = isSubmitted ? MaisTheme.cyanTint : MaisTheme.accentTint
    let tileTint = isSubmitted ? MaisTheme.cyan : MaisTheme.lavender

    return HStack(alignment: .top, spacing: 12) {
      MaisIconTile(
        size: 36,
        radius: 10,
        symbol: isSubmitted ? "clock" : task.symbol,
        tint: tileTint,
        fill: tileFill
      )
      .padding(.top, 2)

      VStack(alignment: .leading, spacing: 4) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(task.title)
            .font(.system(size: 15.5, weight: .semibold))
            .foregroundStyle(MaisTheme.ink)
            .lineLimit(1)
          Spacer(minLength: 4)
          Text(MaisRelativeTime.string(fromMs: task.updatedAt))
            .font(.system(size: 12).monospacedDigit())
            .foregroundStyle(MaisTheme.ink3)
        }

        if !task.details.isEmpty {
          Text(task.details)
            .font(.system(size: 13.5))
            .foregroundStyle(MaisTheme.ink2)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
        }

        HStack(spacing: 5) {
          Text(isSubmitted ? "等待 Bot 更新" : task.actionLabel)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(tint)
          if task.confirmation == .askUser && !isSubmitted {
            Text("·")
              .foregroundStyle(MaisTheme.ink3)
            Text("点击选择")
              .font(.system(size: 12))
              .foregroundStyle(MaisTheme.ink3)
          }
        }
        .padding(.top, 1)
      }

      Image(systemName: "chevron.right")
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(MaisTheme.ink3)
        .padding(.top, 14)
        .accessibilityHidden(true)
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 13)
    .contentShape(Rectangle())
  }
}

private struct TodoRowPressStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background(configuration.isPressed ? Color.white.opacity(0.04) : Color.clear)
      .animation(.easeOut(duration: 0.08), value: configuration.isPressed)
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
          MaisPill(
            title: alreadySubmitted ? "已送出" : task.actionLabel,
            color: alreadySubmitted ? MaisTheme.cyan : MaisTheme.lavender,
            tint: alreadySubmitted ? MaisTheme.cyanTint : MaisTheme.accentTint,
            icon: task.symbol
          )
          Spacer()
          Button {
            dismiss()
          } label: {
            MaisGlassCircle(size: 36) {
              Image(systemName: "xmark")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(MaisTheme.ink2)
            }
          }
          .buttonStyle(.plain)
          .accessibilityLabel("关闭待办")
        }

        VStack(alignment: .leading, spacing: 8) {
          Text(task.title)
            .font(.system(size: 22, weight: .bold))
            .tracking(-0.3)
            .foregroundStyle(MaisTheme.ink)
            .accessibilityAddTraits(.isHeader)
          if !task.details.isEmpty {
            Text(task.details)
              .font(.system(size: 14.5))
              .lineSpacing(3)
              .foregroundStyle(MaisTheme.ink2)
              .textSelection(.enabled)
          }
          Text("更新于 \(MaisRelativeTime.string(fromMs: task.updatedAt))")
            .font(.system(size: 12.5).monospacedDigit())
            .foregroundStyle(MaisTheme.ink3)
        }

        MaisHairline()

        if let error {
          HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle.fill")
              .foregroundStyle(MaisTheme.error)
            Text(error)
              .font(.system(size: 13))
              .foregroundStyle(MaisTheme.error)
          }
          .padding(12)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(MaisTheme.errorTint, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }

        if alreadySubmitted {
          HStack(spacing: 10) {
            MaisDotMatrix(size: 13, color: MaisTheme.cyan, active: true)
            Text("回复已送出，等待 Mais Bot 更新")
              .font(.system(size: 14, weight: .medium))
              .foregroundStyle(MaisTheme.cyan)
          }
          .padding(14)
          .frame(maxWidth: .infinity, alignment: .leading)
          .maisCard(radius: 14)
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
              Text("跳过")
            }
            .buttonStyle(MaisButtonStyle(kind: .secondary, size: .large, fill: true))
            .disabled(sending || (question.state == "open" && question.eventId == question.callId))
            if question.state == "continued" {
              Text("Bot 已结束等待。你可以补答，也可以稍后处理这条待办。")
                .font(.system(size: 12.5))
                .foregroundStyle(MaisTheme.ink3)
            }
          } else if loading {
            HStack(spacing: 10) {
              MaisDotMatrix(size: 13, color: MaisTheme.lavender, active: true)
              Text("正在准备选项…")
                .font(.system(size: 14))
                .foregroundStyle(MaisTheme.ink2)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 28)
          } else {
            Button("重新读取选项") { reloadChoices += 1 }
              .buttonStyle(MaisButtonStyle(kind: .secondary, size: .regular, fill: true))
          }
        } else {
          TextField("输入你的回复…", text: $reply, prompt: Text("输入你的回复…").foregroundColor(MaisTheme.ink3), axis: .vertical)
            .font(.system(size: 15))
            .foregroundStyle(MaisTheme.ink)
            .lineLimit(3...6)
            .padding(14)
            .maisCard(radius: 16, fill: MaisTheme.composerCard)
            .disabled(sending)
          Button {
            Task { await sendReply() }
          } label: {
            Text(sending ? "正在发送…" : "发送回复")
          }
          .buttonStyle(MaisButtonStyle(kind: .primary, size: .large, fill: true))
          .disabled(sending || reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
      .padding(20)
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
