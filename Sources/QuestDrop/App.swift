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
    let server = StreamServer()
    @Published var snapshot = ServerSnapshot()
    @Published var file: MediaFile?
    @Published var selectedDevice = ""
    @Published var projection = Projection.flat
    @Published var stereo = Stereo.mono
    @Published var fileError: String?
    @Published var copied = false
    private var activity: NSObjectProtocol?

    var receiver: Receiver? { snapshot.receivers.first { $0.id == selectedDevice } }
    var canSend: Bool { snapshot.ready && file != nil && receiver?.online == true }

    init() {
        server.onSnapshot = { [weak self] snapshot in
            guard let self else { return }
            self.snapshot = snapshot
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
            load(URL(fileURLWithPath: path)); selectedDevice = id
            projection = Projection(rawValue: state["projection"] as? String ?? "flat") ?? .flat
            stereo = Stereo(rawValue: state["stereo"] as? String ?? "mono") ?? .mono
            server.resume(to: id, projection: projection, stereo: stereo,
                          position: state["position"] as? Double ?? 0, paused: state["paused"] as? Bool ?? false)
        }
    }

    func load(_ url: URL) {
        do {
            let media = try MediaFile(url: url)
            file = media; server.select(media); fileError = nil
            // Explicit filename hints only. Users can correct the suggested mode.
            let name = url.deletingPathExtension().lastPathComponent.lowercased()
            projection = name.contains("180") ? .vr180 : name.contains("360") ? .vr360 : .flat
            stereo = name.contains("sbs") || name.contains("_lr") ? .sbs :
                name.contains("_tb") || name.contains("overunder") ? .tb : .mono
        } catch { fileError = error.localizedDescription }
    }

    func openFile() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.mpeg4Movie, UTType(filenameExtension: "m4v")!, UTType(filenameExtension: "webm") ?? .movie]
        panel.allowsMultipleSelection = false; panel.canChooseDirectories = false
        panel.prompt = "Выбрать видео"
        if panel.runModal() == .OK, let url = panel.url { load(url) }
    }

    func send() { guard canSend else { return }; server.send(to: selectedDevice, projection: projection, stereo: stereo) }
    func control(_ action: String, offset: Double = 0) {
        server.control(action, deviceID: selectedDevice, seekTo: offset, relative: action == "seek")
    }
    func copyAddress() {
        guard let address = snapshot.addresses.first else { return }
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
    @EnvironmentObject var model: AppModel
    @State private var dropping = false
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
            HStack(alignment: .top, spacing: 24) {
                VStack(alignment: .leading, spacing: 18) {
                    eyebrow("01  ВЫБЕРИТЕ ВИДЕО")
                    fileCard
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 7) {
                            Text("Проекция").font(.system(size: 11)).foregroundColor(muted)
                            Picker("Проекция", selection: $model.projection) {
                                ForEach(Projection.allCases, id: \.self) { Text($0.title).tag($0) }
                            }.labelsHidden()
                        }
                        VStack(alignment: .leading, spacing: 7) {
                            Text("Стерео").font(.system(size: 11)).foregroundColor(muted)
                            Picker("Стерео", selection: $model.stereo) {
                                ForEach(Stereo.allCases, id: \.self) { Text($0.title).tag($0) }
                            }.labelsHidden()
                        }
                    }
                    Text("Это формат файла. Обычный плеер браузера сам управляет показом; выбор здесь не гарантирует автоматическое включение 3D.")
                        .font(.system(size: 11)).foregroundColor(muted).fixedSize(horizontal: false, vertical: true)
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
                }.frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 20) {
                    connectionCard
                    playbackCard
                }.frame(width: 310)
            }
            Spacer(minLength: 0)
            HStack {
                Label("Без облака и перекодирования", systemImage: "network")
                Spacer()
                Text("MP4 · M4V · WebM").font(.system(size: 10, design: .monospaced))
            }.font(.system(size: 11)).foregroundColor(muted)
        }.padding(30).background(ink)
    }

    private var fileCard: some View {
        Button { model.openFile() } label: {
            VStack(spacing: 13) {
                Image(systemName: model.file == nil ? "plus.rectangle.on.rectangle" : "film")
                    .font(.system(size: 31, weight: .light)).foregroundColor(accent)
                Text(model.file?.name ?? "Перетащите видео сюда")
                    .font(.system(size: 17, weight: .medium)).lineLimit(2).multilineTextAlignment(.center)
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
        VStack(alignment: .leading, spacing: 15) {
            HStack { Text("Первое подключение").font(.system(size: 16, weight: .medium)); Spacer(); Image(systemName: "link").foregroundColor(accent) }
            Text("1. Откройте этот адрес в браузере Quest.\nMac и шлем должны быть в одной сети.")
                .font(.system(size: 12)).foregroundColor(muted).lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
            if let address = model.snapshot.addresses.first {
                HStack {
                    Text(address).font(.system(size: 12, weight: .medium, design: .monospaced)).textSelection(.enabled)
                    Spacer()
                    Button { model.copyAddress() } label: { Image(systemName: model.copied ? "checkmark" : "doc.on.doc") }
                        .buttonStyle(.plain).foregroundColor(accent).help("Скопировать адрес")
                }.padding(12).background(ink).clipShape(RoundedRectangle(cornerRadius: 9))
                if model.snapshot.addresses.count > 1 {
                    Menu("Другие адреса сети") {
                        ForEach(model.snapshot.addresses.dropFirst(), id: \.self) { address in
                            Button(address) { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(address, forType: .string) }
                        }
                    }.font(.system(size: 10))
                }
            } else {
                Text("Подключите Mac к Wi-Fi или Ethernet.").font(.system(size: 12)).foregroundColor(.orange)
            }
            Text("2. Введите в шлеме код с этого Mac.").font(.system(size: 12)).foregroundColor(muted)
            Text(model.snapshot.pairingCode).font(.system(size: 32, weight: .medium, design: .monospaced))
                .tracking(7).foregroundColor(accent).textSelection(.enabled)
            Divider()
            Text("Обычный плеер работает по этому HTTP-адресу без сертификата. Сохраните страницу в Quest: следующие видео можно отправлять с Mac.")
                .font(.system(size: 11)).foregroundColor(muted).lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
            Button("Проверить плеер на этом Mac") {
                NSWorkspace.shared.open(URL(string: "http://127.0.0.1:43210")!)
            }.buttonStyle(.link).font(.system(size: 11)).disabled(!model.snapshot.ready)
        }.padding(20).background(panelColor).clipShape(RoundedRectangle(cornerRadius: 16))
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
