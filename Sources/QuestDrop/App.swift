import SwiftUI
import AppKit
import UniformTypeIdentifiers
import QuestDropCore

@main
struct Entry {
    static func main() {
        if CommandLine.arguments.contains("--test-server") { Headless.run(); return }
        QuestDropApp.main()
    }
}

@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()
    static let distributionBuild = Bundle.main.object(forInfoDictionaryKey: "QuestDropDistribution") as? Bool == true
    let server = StreamServer(
        trustedTLSDirectory: AppModel.distributionBuild
            ? PCQuestSetup.support.appendingPathComponent("DistributionTLS", isDirectory: true)
            : PCQuestSetup.trusted,
        liveWebAssets: !AppModel.distributionBuild
    )
    @Published var snapshot = ServerSnapshot()
    @Published var file: MediaFile?
    @Published var selectedDevice = ""
    @Published private(set) var projection = Projection.flat
    @Published private(set) var stereo = Stereo.mono
    @Published var fileError: String?
    @Published var copied = false
    @Published var detectingFormat = false
    @Published private(set) var detectedFormat: VideoFormat?
    @Published var settingUp = false
    @Published var setupMessage: String?
    @Published private(set) var connectionAddress: String?
    @Published private(set) var connectionQR: NSImage?
    private var activity: NSObjectProtocol?
    private var formatDetection: Task<Void, Never>?
    private var stereoOverridden = false
    @Published private(set) var preparingMKV = false
    private var addressPublisher = AppModel.distributionBuild ? nil : PCQuestAddressPublisher()

    var receiver: Receiver? { snapshot.receivers.first { $0.id == selectedDevice } }
    var canSend: Bool { snapshot.ready && file != nil && !detectingFormat && receiver?.online == true }
    var videoDescription: String? {
        guard let file, let detectedFormat else { return nil }
        var detail = [file.url.pathExtension.uppercased()]
        if let codec = detectedFormat.codec { detail.append(codec) }
        if let size = detectedFormat.frameSize, (1...65536).contains(size.width), (1...65536).contains(size.height) {
            detail.append("\(Int(size.width)) × \(Int(size.height))")
        }
        return detail.joined(separator: " · ")
    }

    init() {
        server.onSnapshot = { [weak self] snapshot in
            guard let self else { return }
            self.snapshot = snapshot
            self.addressPublisher?.refresh(for: snapshot)
            let secure = snapshot.addresses.first(where: { $0.hasPrefix("https://") })
            let address = AppModel.distributionBuild
                ? secure ?? snapshot.addresses.first
                : secure.flatMap(ConnectionQRCode.publicAddress(for:))
            if self.connectionAddress != address {
                self.connectionAddress = address
                self.connectionQR = address.flatMap(ConnectionQRCode.png(for:)).flatMap(NSImage.init(data:))
            }
            if !snapshot.receivers.contains(where: { $0.id == self.selectedDevice }) {
                self.selectedDevice = snapshot.receivers.first(where: \.online)?.id ?? snapshot.receivers.first?.id ?? ""
            }
            let isConnected = snapshot.receivers.contains(where: \.online)
            if isConnected && self.activity == nil {
                self.activity = ProcessInfo.processInfo.beginActivity(options: [.idleSystemSleepDisabled], reason: "Передача видео на Quest")
            } else if !isConnected, let activity = self.activity {
                ProcessInfo.processInfo.endActivity(activity); self.activity = nil
            }
        }
        server.start()
        let args = CommandLine.arguments
        if let index = args.firstIndex(of: "--resume-state"), args.count > index + 1,
           let data = try? Data(contentsOf: URL(fileURLWithPath: args[index + 1])),
           let state = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let path = state["path"] as? String, let id = state["deviceID"] as? String {
            selectedDevice = id
            projection = Projection(rawValue: state["projection"] as? String ?? "flat") ?? .flat
            stereo = Stereo(rawValue: state["stereo"] as? String ?? "mono") ?? .mono
            stereoOverridden = true
            load(URL(fileURLWithPath: path), detectFormat: false) { [weak self] in
                guard let self else { return }
                server.resume(to: id, projection: projection, stereo: stereo,
                              position: state["position"] as? Double ?? 0, paused: state["paused"] as? Bool ?? false)
            }
        }
    }

    func load(_ url: URL, subtitleURL: URL? = nil, detectFormat: Bool = true, onReady: (() -> Void)? = nil) {
        formatDetection?.cancel()
        detectingFormat = true
        preparingMKV = url.pathExtension.lowercased() == "mkv"
        fileError = nil
        formatDetection = Task {
            defer {
                if !Task.isCancelled { detectingFormat = false; preparingMKV = false }
            }
            do {
                let media = try await MediaFile.prepare(url: url, subtitleURL: subtitleURL)
                try Task.checkCancellation()
                file = media; server.select(media); detectedFormat = nil
                preparingMKV = false
                onReady?()
                let format = await VideoFormat.detect(in: url)
                guard !Task.isCancelled else { return }
                detectedFormat = format
                if detectFormat {
                    projection = format.projection
                    stereo = format.stereo
                    stereoOverridden = false
                }
            } catch {
                if !Task.isCancelled { fileError = error.localizedDescription }
            }
        }
    }

    func chooseProjection(_ projection: Projection) {
        self.projection = projection
        if !stereoOverridden && stereo == .mono, let detectedFormat {
            stereo = detectedFormat.suggestedStereo(for: projection)
        }
    }

    func chooseStereo(_ stereo: Stereo) {
        self.stereo = stereo
        stereoOverridden = true
    }

    func configureMac(token: String, email: String) async {
        guard !settingUp else { return }
        guard let address = PCQuestAddressPublisher.localAddress(in: snapshot) else {
            setupMessage = "Подключите Mac к Wi-Fi или Ethernet."
            return
        }
        settingUp = true; setupMessage = nil
        defer { settingUp = false }
        do {
            try await PCQuestSetup.connect(token: token.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                                           email: email.trimmingCharacters(in: .whitespacesAndNewlines), address: address)
        } catch {
            setupMessage = (error as? PCQuestSetup.Failure)?.errorDescription ?? "Не удалось завершить настройку Mac."
        }
        addressPublisher = PCQuestAddressPublisher()
        addressPublisher?.refresh(for: snapshot)
    }

    func copyInvitation() async {
        do {
            let invitation = try await PCQuestSetup.invite()
            NSPasteboard.general.clearContents(); NSPasteboard.general.setString(invitation, forType: .string)
            setupMessage = "Приглашение скопировано. Оно действует 30 минут."
        } catch { setupMessage = "Не удалось создать приглашение." }
    }

    func openFile() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.mpeg4Movie, UTType(filenameExtension: "m4v")!, UTType(filenameExtension: "webm") ?? .movie,
                                     UTType(importedAs: "org.matroska.mkv", conformingTo: .movie)]
        panel.allowsMultipleSelection = false; panel.canChooseDirectories = false
        panel.prompt = "Выбрать видео"
        if panel.runModal() == .OK, let url = panel.url { load(url) }
    }

    func openSubtitles() {
        guard let file else { return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "srt") ?? .plainText]
        panel.directoryURL = file.url.deletingLastPathComponent()
        panel.prompt = "Выбрать субтитры"
        if panel.runModal() == .OK, let url = panel.url {
            load(file.url, subtitleURL: url, detectFormat: false)
        }
    }

    func send() { guard canSend else { return }; server.send(to: selectedDevice, projection: projection, stereo: stereo) }
    func control(_ action: String, offset: Double = 0) {
        server.control(action, deviceID: selectedDevice, seekTo: offset, relative: action == "seek")
    }
    func copyAddress() {
        guard let address = connectionAddress else { return }
        NSPasteboard.general.clearContents(); NSPasteboard.general.setString(address, forType: .string)
        copied = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.copied = false }
    }
}

class AppDelegate: NSObject, NSApplicationDelegate {
    func application(_ sender: NSApplication, openFiles filenames: [String]) {
        if let path = filenames.first { AppModel.shared.load(URL(fileURLWithPath: path)) }
        sender.reply(toOpenOrPrint: .success)
        sender.activate(ignoringOtherApps: true)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

struct QuestDropApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var delegate
    @StateObject private var model = AppModel.shared
    var body: some Scene {
        WindowGroup("QuestDrop") {
            ContentView().environmentObject(model).preferredColorScheme(.dark)
                .frame(minWidth: 870, minHeight: 720)
        }
        .defaultSize(width: 920, height: 740)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("Открыть видео…") { model.openFile() }.keyboardShortcut("o")
                Button("Отправить на Quest") { model.send() }.keyboardShortcut(.return).disabled(!model.canSend)
            }
        }
    }
}

private let ink = Color(red: 0.065, green: 0.073, blue: 0.095)
private let panelColor = Color(red: 0.115, green: 0.126, blue: 0.155)
private let accent = Color(red: 0.78, green: 0.90, blue: 0.64)
private let muted = Color(red: 0.62, green: 0.66, blue: 0.74)

struct ContentView: View {
    private let connectionCardWidth: CGFloat = 310
    @EnvironmentObject var model: AppModel
    @State private var dropping = false
    @State private var enrollmentOpen = false
    @State private var invitation = ""
    @State private var acmeEmail = ""
    @State private var termsAccepted = false
    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            HStack(alignment: .center) {
                Image(systemName: "play.rectangle.on.rectangle.fill").font(.system(size: 29)).foregroundColor(accent)
                VStack(alignment: .leading, spacing: 3) {
                    Text("QuestDrop").font(.system(size: 25, weight: .semibold))
                    Text("С вашего Mac. Прямо в шлем.").font(.system(size: 12)).foregroundColor(muted)
                }
                Spacer()
                HStack(spacing: 7) {
                    Circle().fill(model.snapshot.ready ? accent : .orange).frame(width: 6, height: 6)
                    Text(model.snapshot.ready ? "Локальная сеть" : "Запуск сервера…").font(.system(size: 11, weight: .medium))
                }.padding(.horizontal, 12).padding(.vertical, 8).background(panelColor).clipShape(Capsule())
            }
            ScrollView {
                HStack(alignment: .top, spacing: 24) {
                    videoPanel.frame(maxWidth: .infinity, alignment: .leading)
                    VStack(alignment: .leading, spacing: 20) {
                        connectionCard
                        playbackCard
                    }.frame(width: connectionCardWidth)
                }
            }
            HStack {
                Label("Без облака и перекодирования", systemImage: "network")
                Spacer()
                Text("MP4 · M4V · WebM").font(.system(size: 10, design: .monospaced))
            }.font(.system(size: 11)).foregroundColor(muted)
        }.padding(30).background(ink)
            .sheet(isPresented: $enrollmentOpen) { enrollmentSheet }
    }

    private var videoPanel: some View {
        VStack(alignment: .leading, spacing: 18) {
            eyebrow("01  ВЫБЕРИТЕ ВИДЕО")
            fileCard
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 7) {
                    Text("Проекция").font(.system(size: 11)).foregroundColor(muted)
                    Picker("Проекция", selection: Binding(get: { model.projection }, set: { model.chooseProjection($0) })) {
                        ForEach(Projection.allCases, id: \.self) { Text($0.title).tag($0) }
                    }.labelsHidden()
                }
                VStack(alignment: .leading, spacing: 7) {
                    Text("Стерео").font(.system(size: 11)).foregroundColor(muted)
                    Picker("Стерео", selection: Binding(get: { model.stereo }, set: { model.chooseStereo($0) })) {
                        ForEach(Stereo.allCases, id: \.self) { Text($0.title).tag($0) }
                    }.labelsHidden()
                }
            }.disabled(model.detectingFormat)
            Text(formatHint)
                .font(.system(size: 11)).foregroundColor(muted).fixedSize(horizontal: false, vertical: true)
            if let file = model.file {
                HStack(spacing: 8) {
                    Button(file.subtitleName == nil ? "Добавить SRT…" : "Заменить SRT…") { model.openSubtitles() }
                        .buttonStyle(.link).disabled(model.detectingFormat)
                    if let name = file.subtitleName { Text(name).lineLimit(1) }
                }.font(.system(size: 11)).foregroundColor(muted)
                if let warning = file.subtitleWarning {
                    Text(warning).font(.system(size: 11)).foregroundColor(.orange)
                }
            }
            Divider().padding(.vertical, 2)
            eyebrow("02  ОТПРАВЬТЕ НА УСТРОЙСТВО")
            devices
            Button { model.send() } label: {
                HStack {
                    Text("Отправить на Quest").font(.system(size: 14, weight: .semibold))
                    Spacer(); Image(systemName: "arrow.up.right")
                }.padding(.horizontal, 18).frame(height: 48).contentShape(Rectangle())
            }.buttonStyle(.plain).background(model.canSend ? accent : panelColor)
                .foregroundColor(model.canSend ? ink : muted).clipShape(RoundedRectangle(cornerRadius: 12))
                .disabled(!model.canSend)
            if let error = model.fileError ?? model.snapshot.error {
                Text(error).font(.system(size: 12)).foregroundColor(.orange).textSelection(.enabled)
            }
        }
    }

    private var fileCard: some View {
        Button { model.openFile() } label: {
            VStack(spacing: 13) {
                Image(systemName: model.file == nil ? "plus.rectangle.on.rectangle" : "film")
                    .font(.system(size: 31, weight: .light)).foregroundColor(accent)
                Text(model.file?.name ?? "Перетащите видео сюда")
                    .font(.system(size: 17, weight: .medium)).lineLimit(2).multilineTextAlignment(.center)
                if let description = model.videoDescription {
                    Text(description).font(.system(size: 11, design: .monospaced)).foregroundColor(accent)
                }
                Text(model.file.map { ByteCountFormatter.string(fromByteCount: Int64($0.size), countStyle: .file) + " · Выбрать другой файл" } ?? "или нажмите, чтобы выбрать файл")
                    .font(.system(size: 11)).foregroundColor(muted)
            }.frame(maxWidth: .infinity).frame(height: 168).padding(.horizontal, 15).contentShape(Rectangle())
        }.buttonStyle(.plain).background(dropping ? accent.opacity(0.12) : panelColor)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(dropping ? accent : Color.white.opacity(0.12), style: StrokeStyle(lineWidth: 1, dash: [5, 5])))
            .onDrop(of: [UTType.fileURL], isTargeted: $dropping) { providers in
                guard let provider = providers.first else { return false }
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    if let url { DispatchQueue.main.async { model.load(url) } }
                }
                return true
            }
    }

    private var formatHint: String {
        if model.preparingMKV { return "Открываем MKV…" }
        if model.detectingFormat { return "Читаем метаданные видео…" }
        if model.detectedFormat?.unsupportedLayout == true { return "Проекция или стереораскладка из метаданных не поддерживается WebXR." }
        return "Проекцию и стерео можно поправить перед отправкой."
    }

    private var devices: some View {
        Group {
            if model.snapshot.receivers.isEmpty {
                HStack(spacing: 12) {
                    Image(systemName: "eyeglasses").font(.system(size: 23)).foregroundColor(muted)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Подключите первый Quest").font(.system(size: 13, weight: .medium))
                        Text("Адрес и код подключения — справа").font(.system(size: 11)).foregroundColor(muted)
                    }; Spacer()
                }.padding(15).background(panelColor).clipShape(RoundedRectangle(cornerRadius: 12))
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Picker("Устройство", selection: $model.selectedDevice) {
                        ForEach(model.snapshot.receivers) { receiver in
                            Text(receiver.name + (receiver.online ? " · онлайн" : " · не в сети")).tag(receiver.id)
                        }
                    }.labelsHidden()
                    if let receiver = model.receiver {
                        HStack {
                            Circle().fill(receiver.online ? accent : muted).frame(width: 6, height: 6)
                            Text(receiver.online ? receiver.status : "Откройте страницу QuestDrop в шлеме")
                            Spacer()
                            Button { model.server.forget(receiver.id) } label: { Image(systemName: "xmark.circle") }
                                .buttonStyle(.plain).help("Забыть устройство и отозвать доступ")
                        }.font(.system(size: 11)).foregroundColor(muted)
                    }
                }.padding(15).background(panelColor).clipShape(RoundedRectangle(cornerRadius: 12))
            }
        }
    }

    private var connectionCard: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let qr = model.connectionQR {
                Image(nsImage: qr).interpolation(.none).resizable()
                    .frame(width: connectionCardWidth, height: connectionCardWidth)
                    .accessibilityLabel("QR-код адреса плеера")
            }
            VStack(alignment: .leading, spacing: 10) {
                Text("Подключение Quest").font(.system(size: 16, weight: .medium))
                if let address = model.connectionAddress {
                    HStack {
                        Text(address).font(.system(size: 10, weight: .medium, design: .monospaced)).textSelection(.enabled)
                        Spacer()
                        Button { model.copyAddress() } label: { Image(systemName: model.copied ? "checkmark" : "doc.on.doc") }
                            .buttonStyle(.plain).foregroundColor(accent).help("Скопировать адрес")
                    }.padding(8).background(ink).clipShape(RoundedRectangle(cornerRadius: 9))
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Код сопряжения").font(.system(size: 11)).foregroundColor(muted)
                        Text(model.snapshot.pairingCode).font(.system(size: 24, weight: .medium, design: .monospaced))
                            .tracking(4).foregroundColor(accent).textSelection(.enabled)
                    }
                    Text("Mac и Quest должны быть в одной сети.")
                        .font(.system(size: 12)).foregroundColor(muted)
                    if !AppModel.distributionBuild && PCQuestSetup.canInvite {
                        Button("Скопировать приглашение для нового Mac") { Task { await model.copyInvitation() } }
                            .buttonStyle(.link).font(.system(size: 11))
                    }
                    if !AppModel.distributionBuild && PCQuestSetup.needsRenewal {
                        Button("Завершить настройку HTTPS") { enrollmentOpen = true }
                            .buttonStyle(.link).font(.system(size: 11))
                    }
                    Button("Проверить плеер на этом Mac") {
                        if let url = URL(string: address) { NSWorkspace.shared.open(url) }
                    }.buttonStyle(.link).font(.system(size: 11)).disabled(!model.snapshot.ready)
                } else {
                    if AppModel.distributionBuild {
                        Text("Подключите Mac и Quest к одной локальной сети.")
                            .font(.system(size: 12)).foregroundColor(muted)
                    } else {
                        Button("Настроить HTTPS на этом Mac") { enrollmentOpen = true }.disabled(model.settingUp)
                    }
                    if !model.snapshot.pairingCode.isEmpty {
                        Text("Код сопряжения \(model.snapshot.pairingCode)").font(.system(size: 11)).textSelection(.enabled)
                    }
                }
                if let message = model.setupMessage ?? model.snapshot.secureError {
                    Text(message).font(.system(size: 11)).foregroundColor(muted)
                }
            }.padding(20)
        }.background(panelColor).clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var enrollmentSheet: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Настройка HTTPS").font(.headline)
            if PCQuestSetup.pendingHostname == nil {
                SecureField("Одноразовое приглашение", text: $invitation)
            }
            TextField("Почта для Let’s Encrypt", text: $acmeEmail)
            Toggle("Я принимаю условия Let’s Encrypt", isOn: $termsAccepted)
            Link("Условия подписчика", destination: URL(string: "https://letsencrypt.org/repository/")!)
            if model.settingUp { ProgressView("Настраиваем DNS и выпускаем сертификат…") }
            else if let message = model.setupMessage { Text(message).foregroundColor(.orange) }
            HStack {
                Button("Закрыть") { enrollmentOpen = false }.disabled(model.settingUp)
                Spacer()
                Button("Подключить Mac") {
                    Task {
                        await model.configureMac(token: invitation, email: acmeEmail)
                        if model.setupMessage == nil { enrollmentOpen = false; invitation = "" }
                    }
                }.disabled(!termsAccepted || acmeEmail.isEmpty ||
                    (PCQuestSetup.pendingHostname == nil && invitation.isEmpty) || model.settingUp)
            }
        }.padding(24).frame(width: 405)
    }

    private var playbackCard: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack {
                Text("Воспроизведение").font(.system(size: 13, weight: .medium))
                Spacer()
                Text(time(model.receiver?.position ?? 0) + " / " + time(model.receiver?.duration ?? 0))
                    .font(.system(size: 10, design: .monospaced)).foregroundColor(muted)
            }
            HStack(spacing: 0) {
                control("gobackward.10", "Назад на 10 секунд") { model.control("seek", offset: -10) }
                control("play.fill", "Воспроизвести") { model.control("play") }
                control("pause.fill", "Пауза") { model.control("pause") }
                control("goforward.10", "Вперёд на 10 секунд") { model.control("seek", offset: 10) }
                control("stop.fill", "Остановить передачу") { model.control("stop") }
            }.disabled(model.receiver?.online != true || model.receiver?.hasMedia != true)
            Text("Браузер может попросить нажать Play в шлеме для запуска звука.")
                .font(.system(size: 10)).foregroundColor(muted).fixedSize(horizontal: false, vertical: true)
        }.padding(20).background(panelColor).clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func eyebrow(_ value: String) -> some View {
        Text(value).font(.system(size: 10, weight: .semibold)).tracking(1.5).foregroundColor(muted)
    }
    private func control(_ icon: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: icon).frame(maxWidth: .infinity).frame(height: 32).contentShape(Rectangle()) }
            .buttonStyle(.plain).help(label).accessibilityLabel(label)
    }
    private func time(_ value: Double) -> String {
        let seconds = max(0, Int(value)); return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}
