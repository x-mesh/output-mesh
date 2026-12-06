import AppKit
import ApplicationServices

struct Document: Encodable {
    let projectID: String
    let projectTitle: String
    let id: String
    let title: String
    let text: String
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(element, key as CFString, &value)
    return value
}

func fail(_ message: String, code: Int32) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

func collectDocuments(in element: AXUIElement, frameID: String? = nil, project: (id: String, title: String)? = nil, depth: Int = 0, seen: inout Set<String>, documents: inout [Document]) {
    guard depth < 80 else { return }
    var id = frameID
    var currentProject = project
    let role = attribute(element, "AXRole") as? String
    if role == "AXWebArea", let url = attribute(element, "AXURL") as? URL {
        let segments = url.path.split(separator: "/")
        if url.scheme == "https", url.host == "claude.ai", segments.count == 3,
           segments[0] == "epitaxy", segments[1] == "project",
           let title = attribute(element, "AXTitle") as? String, title.hasSuffix(" - Claude Code") {
            currentProject = (String(segments[2]), String(title.dropLast(" - Claude Code".count)))
        }
        let suffix = ".frame.claudeusercontent.com"
        if url.scheme == "https", let host = url.host, host.hasSuffix(suffix),
           let uuid = UUID(uuidString: String(host.dropLast(suffix.count))) {
            let documentID = uuid.uuidString.lowercased()
            id = url.path.hasPrefix("/_f/") || documentID == frameID ? documentID : nil
        } else {
            id = nil
        }
    }
    if role == "AXTextArea", let id, !seen.contains(id), let currentProject,
       let value = attribute(element, "AXValue") as? String {
        let text = value.replacingOccurrences(of: "\u{200b}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        if let title = text.split(separator: "\n", maxSplits: 1).first, !title.isEmpty {
            seen.insert(id)
            documents.append(Document(projectID: currentProject.id, projectTitle: currentProject.title, id: id, title: String(title), text: text))
            return
        }
    }
    for child in attribute(element, "AXChildren") as? [AXUIElement] ?? [] {
        collectDocuments(in: child, frameID: id, project: currentProject, depth: depth + 1, seen: &seen, documents: &documents)
    }
}

func documentLinkID(_ element: AXUIElement) -> String? {
    guard attribute(element, "AXRole") as? String == "AXLink",
          let url = attribute(element, "AXURL") as? URL, url.scheme == "https", url.host == "claude.ai",
          url.path.hasPrefix("/code/artifact/"),
          let uuid = UUID(uuidString: String(url.path.dropFirst("/code/artifact/".count))) else { return nil }
    return uuid.uuidString.lowercased()
}

func findElements(in element: AXUIElement, depth: Int = 0, where matches: (AXUIElement) -> Bool) -> [AXUIElement] {
    guard depth < 80 else { return [] }
    let own = matches(element) ? [element] : []
    return own + (attribute(element, "AXChildren") as? [AXUIElement] ?? []).flatMap {
        findElements(in: $0, depth: depth + 1, where: matches)
    }
}

func projectPage(_ element: AXUIElement) -> URL? {
    guard attribute(element, "AXRole") as? String == "AXWebArea",
          let url = attribute(element, "AXURL") as? URL, url.scheme == "https", url.host == "claude.ai",
          url.path.hasPrefix("/epitaxy/project/"), url.path.split(separator: "/").count == 3 else { return nil }
    return url
}

func clickLink(_ link: AXUIElement) {
    if let position = attribute(link, "AXPosition"), let size = attribute(link, "AXSize"),
       CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() {
        var point = CGPoint.zero
        var bounds = CGSize.zero
        AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point)
        AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &bounds)
        if bounds.width > 0, bounds.height > 0 {
            point.x += bounds.width / 2
            point.y += bounds.height / 2
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.12)
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            return
        }
    }
    AXUIElementPerformAction(link, "AXPress" as CFString)
}

func goBack() {
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: 33, keyDown: down)
        event?.flags = .maskCommand
        event?.post(tap: .cghidEventTap)
    }
}

struct Capture: Encodable {
    let documents: [Document]
    let unreadable: [String]
}

guard let claude = NSRunningApplication.runningApplications(withBundleIdentifier: "com.anthropic.claudefordesktop").first else {
    fail("Open a project in Claude Desktop.", code: 3)
}
guard AXIsProcessTrusted() else { fail("Allow Accessibility access for this terminal in macOS System Settings.", code: 2) }
let app = AXUIElementCreateApplication(claude.processIdentifier)
func windows() -> [AXUIElement] { attribute(app, "AXWindows") as? [AXUIElement] ?? [] }
func openDocuments(in windows: [AXUIElement]) -> [Document] {
    var documents: [Document] = []
    var seen: Set<String> = []
    for window in windows {
        collectDocuments(in: window, seen: &seen, documents: &documents)
    }
    return documents
}

let initial = windows()
var documents = openDocuments(in: initial)
var unreadable: [String] = []
if CommandLine.arguments.contains("--project") {
    guard let window = initial.first,
          let page = findElements(in: window, where: { projectPage($0) != nil }).first,
          let project = projectPage(page) else { fail("Open the Claude Desktop project overview first.", code: 4) }
    if documents.contains(where: { $0.projectID == project.lastPathComponent }) {
        fail("Open the project overview with its document list visible.", code: 4)
    }
    documents = []
    let ids = findElements(in: page, where: { documentLinkID($0) != nil }).compactMap(documentLinkID)
    var visited: Set<String> = []
    claude.activate(options: [])
    Thread.sleep(forTimeInterval: 0.4)
    for id in ids where visited.insert(id).inserted {
        var captured: Document?
        for index in 0..<3 {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == claude.processIdentifier,
                  let current = windows().first else { break }
            let links = findElements(in: current, where: { documentLinkID($0) == id }).reversed()
            guard let link = links.dropFirst(index).first else { break }
            clickLink(link)
            for _ in 0..<15 {
                Thread.sleep(forTimeInterval: 0.2)
                captured = openDocuments(in: windows()).first { $0.id == id && $0.projectID == project.lastPathComponent }
                if captured != nil { break }
            }
            if captured != nil { break }
        }
        if let captured {
            documents.append(captured)
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == claude.processIdentifier {
                goBack()
                Thread.sleep(forTimeInterval: 0.35)
            }
        } else {
            unreadable.append(id)
        }
    }
}
guard !documents.isEmpty || !unreadable.isEmpty else {
    fail("No readable Claude Desktop project documents were found.", code: 4)
}
FileHandle.standardOutput.write(try JSONEncoder().encode(Capture(documents: documents, unreadable: unreadable)))
