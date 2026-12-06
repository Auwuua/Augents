import AppKit
import EventKit
import Foundation

struct CalendarSelection: Decodable {
    let sourceId: String
    let calendarId: String
    let share: [String]
}

struct Request: Decodable {
    let operation: String
    let startsAt: String?
    let endsAt: String?
    let calendars: [CalendarSelection]?
}

@MainActor
final class CalendarReaderApp: NSObject, NSApplicationDelegate {
    let store = EKEventStore()
    let input: URL
    let output: URL
    let iso = ISO8601DateFormatter()

    init(input: String, output: String) {
        self.input = URL(fileURLWithPath: input)
        self.output = URL(fileURLWithPath: output)
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Task {
            do {
                let request = try JSONDecoder().decode(Request.self, from: Data(contentsOf: input))
                try await handle(request)
            } catch {
                finish(["status": "unavailable", "reason": "request"])
            }
        }
    }

    func handle(_ request: Request) async throws {
        let authorization = EKEventStore.authorizationStatus(for: .event)
        if request.operation == "authorize" {
            if authorization == .notDetermined {
                NSApplication.shared.activate(ignoringOtherApps: true)
                _ = try await store.requestFullAccessToEvents()
            }
            let granted = EKEventStore.authorizationStatus(for: .event) == .fullAccess
            finish(["status": granted ? "available" : "unavailable", "reason": "permission"])
            return
        }
        guard authorization == .fullAccess else {
            finish(["status": "unavailable", "reason": String(describing: authorization)])
            return
        }

        let iCloud = store.calendars(for: .event).filter {
            $0.source.sourceType == .calDAV && $0.source.title.caseInsensitiveCompare("iCloud") == .orderedSame
        }
        if request.operation == "list" {
            finish(["status": "available", "calendars": iCloud.map {
                ["title": $0.title, "sourceId": $0.source.sourceIdentifier, "calendarId": $0.calendarIdentifier]
            }])
            return
        }
        guard request.operation == "read", let selections = request.calendars, !selections.isEmpty,
              let start = request.startsAt.flatMap(iso.date(from:)),
              let end = request.endsAt.flatMap(iso.date(from:)), end > start, end.timeIntervalSince(start) <= 26 * 3600 else {
            finish(["status": "unavailable", "reason": "range"])
            return
        }
        var calendars: [EKCalendar] = []
        var sharing: [String: Set<String>] = [:]
        for selection in selections {
            guard let calendar = iCloud.first(where: {
                $0.calendarIdentifier == selection.calendarId && $0.source.sourceIdentifier == selection.sourceId
            }) else {
                finish(["status": "unavailable", "reason": "selection"])
                return
            }
            calendars.append(calendar)
            sharing[selection.calendarId] = Set(selection.share)
        }
        let predicate = store.predicateForEvents(withStart: start, end: end, calendars: calendars)
        let events = store.events(matching: predicate)
            .filter { $0.startDate < end && $0.endDate > start }
            .compactMap { event -> [String: Any]? in
                guard let fields = sharing[event.calendar.calendarIdentifier] else { return nil }
                var item: [String: Any]
                if event.isAllDay {
                    let day = DateFormatter()
                    day.locale = Locale(identifier: "en_US_POSIX")
                    day.timeZone = event.timeZone ?? TimeZone.current
                    day.dateFormat = "yyyy-MM-dd"
                    item = ["kind": "allDay", "startsOn": day.string(from: event.startDate),
                            "endsOn": day.string(from: event.endDate)]
                } else {
                    item = ["kind": "timed", "startsAt": iso.string(from: event.startDate),
                            "endsAt": iso.string(from: event.endDate)]
                    switch event.availability {
                    case .busy: item["availability"] = "busy"
                    case .free: item["availability"] = "free"
                    case .tentative: item["availability"] = "tentative"
                    default: break
                    }
                }
                if fields.contains("title") { item["title"] = event.title }
                if fields.contains("location") { item["location"] = event.location }
                if fields.contains("hasOnlineJoin") { item["url"] = event.url?.absoluteString }
                if fields.contains("hasOnlineJoin") || fields.contains("link") { item["notes"] = event.notes }
                item["calendarId"] = event.calendar.calendarIdentifier
                return item
            }
        finish(["status": "available", "events": events])
    }

    func finish(_ response: [String: Any]) {
        do {
            let data = try JSONSerialization.data(withJSONObject: response)
            try data.write(to: output, options: .atomic)
        } catch {
            FileHandle.standardError.write(Data("Calendar reader could not write its local response.\n".utf8))
        }
        NSApplication.shared.terminate(nil)
    }
}

guard CommandLine.arguments.count == 3 else { exit(2) }
MainActor.assumeIsolated {
    let application = NSApplication.shared
    let reader = CalendarReaderApp(input: CommandLine.arguments[1], output: CommandLine.arguments[2])
    application.delegate = reader
    application.setActivationPolicy(.accessory)
    application.run()
    withExtendedLifetime(reader) {}
}
