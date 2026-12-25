import Capacitor
import Foundation
import UserNotifications

// MARK: - Persisted Models

private struct PersistedOfflineItem: Codable {
    let key: String
    let id: String
    let offlineVideoId: String
    let kind: String // "video" | "gif"
    let title: String
    let thumbnailUrl: String?
    let sourceUrl: String?
    let creatorName: String?
    let creatorHandle: String?
    let creatorAvatar: String?
    let creatorUrl: String?
    let platform: String?
    let duration: String?
    let resolution: String?
    let savedAt: Int64
    let localFileName: String
    let mimeType: String
    let fileSizeBytes: Int64
}

private struct PersistedOfflinePlaylistManifest: Codable {
    let id: String
    var name: String
    var description: String
    var coverUrl: String
    var updatedAt: Int64
    var items: [PersistedOfflineItem]
}

private struct PersistedDownloadItemPayload: Codable {
    let key: String
    let id: String
    let offlineVideoId: String
    let kind: String
    let title: String
    let sourceUrl: String?
    let thumbnailUrl: String?
    let streamUrl: String?
    let creatorName: String?
    let creatorHandle: String?
    let creatorAvatar: String?
    let creatorUrl: String?
    let platform: String?
    let duration: String?
    let resolution: String?
}

private enum DownloadTaskStatus: String, Codable {
    case pending
    case resolving
    case downloading
    case paused
    case completed
    case failed
    case cancelled
}

private struct PersistedDownloadRecord: Codable {
    let offlineVideoId: String
    let playlistId: String?
    let playlistName: String?
    let playlistDescription: String?
    let playlistCoverUrl: String?
    let serverBaseUrl: String
    let discreetLockScreen: Bool
    let language: String
    let payload: PersistedDownloadItemPayload

    var status: DownloadTaskStatus
    var resolvedDownloadUrl: String?
    var mimeType: String?
    var etag: String?
    var receivedBytes: Int64
    var expectedTotalBytes: Int64
    var usingRangeAppend: Bool
    var rangeAppendBaseOffset: Int64
    var resumeDataFileName: String?
    var partialFileName: String?
    var localFileName: String?
    var errorMessage: String?
    var createdAt: Int64
    var updatedAt: Int64
}

private struct PersistedQueueState: Codable {
    var records: [String: PersistedDownloadRecord] = [:]
    var playlistTotals: [String: Int] = [:]
    var playlistNotified: [String: Bool] = [:]
}

private struct ResolveOfflineVideoRequest: Encodable {
    let profile_url: String
    let profile_name: String
    let video_url: String
    let video_id: String
    let title: String
    let thumbnail_url: String?
    let stream_url: String?
}

private struct ResolveOfflineVideoResponse: Decodable {
    let stream_url: String?
    let proxy_url: String?
    let is_hls: Bool?
    let mime_type: String?
    let thumbnail_url: String?
}

// MARK: - Background Download Coordinator

/// Process-wide singleton managing the background URLSession so AppDelegate can
/// hand off `handleEventsForBackgroundURLSession` even before the Capacitor
/// WebView bridge finishes initializing after a background relaunch.
final class ImageXBackgroundDownloadManager: NSObject, URLSessionDownloadDelegate {
    static let shared = ImageXBackgroundDownloadManager()
    static let sessionIdentifier = "com.imagex.app.background-downloads"

    typealias EventEmitter = (_ eventName: String, _ payload: [String: Any]) -> Void

    private let stateQueue = DispatchQueue(label: "com.imagex.app.offline-download-state")
    private let fileManager = FileManager.default
    private let completionLock = NSLock()
    private var backgroundCompletionHandlers: [String: () -> Void] = [:]
    private var eventEmitter: EventEmitter?

    private var queueState = PersistedQueueState()
    private var manifests: [PersistedOfflinePlaylistManifest] = []
    private var taskIdToOfflineId: [Int: String] = [:]
    private var resolvingIds: Set<String> = []
    private var lastProgressEmitAt: [String: TimeInterval] = [:]

    private lazy var resolveSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 60
        config.waitsForConnectivity = true
        return URLSession(configuration: config)
    }()

    private lazy var backgroundSession: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        config.isDiscretionary = false
        config.sessionSendsLaunchEvents = true
        config.allowsCellularAccess = true
        config.waitsForConnectivity = true
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 60 * 60 * 24 // 24 hours
        config.httpMaximumConnectionsPerHost = 2
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    // Directories under Application Support/ImageXOffline/
    private let rootDir: URL
    private let mediaDir: URL
    private let partialDir: URL
    private let resumeDir: URL
    private let queueFileUrl: URL
    private let manifestFileUrl: URL

    private override init() {
        let appSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fileManager.temporaryDirectory
        self.rootDir = appSupport.appendingPathComponent("ImageXOffline", isDirectory: true)
        self.mediaDir = rootDir.appendingPathComponent("media", isDirectory: true)
        self.partialDir = rootDir.appendingPathComponent("partial", isDirectory: true)
        self.resumeDir = rootDir.appendingPathComponent("resume", isDirectory: true)
        self.queueFileUrl = rootDir.appendingPathComponent("queue.json", isDirectory: false)
        self.manifestFileUrl = rootDir.appendingPathComponent("manifest.json", isDirectory: false)

        super.init()
        ensureDirectories()
        stateQueue.sync {
            loadStateLocked()
        }
        // Reattach delegate immediately to any active background tasks from a prior launch.
        _ = backgroundSession
        reattachExistingTasks()
    }

    func setEventEmitter(_ emitter: EventEmitter?) {
        completionLock.lock()
        eventEmitter = emitter
        completionLock.unlock()
    }

    func attachBackgroundSessionCompletion(identifier: String, completionHandler: @escaping () -> Void) {
        completionLock.lock()
        backgroundCompletionHandlers[identifier] = completionHandler
        completionLock.unlock()
        // Touching `backgroundSession` ensures iOS delivers pending delegate callbacks.
        if identifier == Self.sessionIdentifier {
            _ = backgroundSession
        }
    }

    // MARK: - Public API

    func enqueuePlaylist(
        playlistId: String,
        name: String,
        description: String,
        coverUrl: String,
        items: [[String: Any]],
        serverBaseUrl: String,
        discreetLockScreen: Bool,
        language: String
    ) -> [String] {
        let cleanBase = normalizeBaseUrl(serverBaseUrl)
        guard !cleanBase.isEmpty else { return [] }

        var enqueuedIds: [String] = []
        let now = nowMillis()

        stateQueue.sync {
            var validCount = 0
            for raw in items {
                guard let payload = parseItemPayload(raw) else { continue }
                validCount += 1
                let offlineId = payload.offlineVideoId
                enqueuedIds.append(offlineId)

                if let existing = queueState.records[offlineId],
                   existing.status == .completed,
                   let fileName = existing.localFileName,
                   fileManager.fileExists(atPath: mediaDir.appendingPathComponent(fileName).path) {
                    upsertManifestLocked(record: existing, localFileName: fileName, fileSizeBytes: fileSize(mediaDir.appendingPathComponent(fileName)))
                    continue
                }

                let existing = queueState.records[offlineId]
                let record = PersistedDownloadRecord(
                    offlineVideoId: offlineId,
                    playlistId: playlistId,
                    playlistName: name,
                    playlistDescription: description,
                    playlistCoverUrl: coverUrl,
                    serverBaseUrl: cleanBase,
                    discreetLockScreen: discreetLockScreen,
                    language: language,
                    payload: payload,
                    status: existing?.status == .downloading ? .downloading : .pending,
                    resolvedDownloadUrl: existing?.resolvedDownloadUrl,
                    mimeType: existing?.mimeType,
                    etag: existing?.etag,
                    receivedBytes: existing?.receivedBytes ?? 0,
                    expectedTotalBytes: existing?.expectedTotalBytes ?? 0,
                    usingRangeAppend: existing?.usingRangeAppend ?? false,
                    rangeAppendBaseOffset: existing?.rangeAppendBaseOffset ?? 0,
                    resumeDataFileName: existing?.resumeDataFileName,
                    partialFileName: existing?.partialFileName,
                    localFileName: existing?.localFileName,
                    errorMessage: nil,
                    createdAt: existing?.createdAt ?? now,
                    updatedAt: now
                )
                queueState.records[offlineId] = record
            }
            if validCount > 0 {
                queueState.playlistTotals[playlistId] = validCount
                queueState.playlistNotified[playlistId] = false
            }
            saveQueueStateLocked()
        }

        for offlineId in enqueuedIds {
            startOrResumeItem(offlineVideoId: offlineId)
        }
        return enqueuedIds
    }

    func enqueueItem(
        rawItem: [String: Any],
        playlistId: String?,
        playlistName: String?,
        playlistDescription: String?,
        playlistCoverUrl: String?,
        serverBaseUrl: String,
        discreetLockScreen: Bool,
        language: String
    ) -> String? {
        let cleanBase = normalizeBaseUrl(serverBaseUrl)
        guard !cleanBase.isEmpty, let payload = parseItemPayload(rawItem) else {
            return nil
        }

        let offlineId = payload.offlineVideoId
        let now = nowMillis()

        stateQueue.sync {
            let existing = queueState.records[offlineId]
            let record = PersistedDownloadRecord(
                offlineVideoId: offlineId,
                playlistId: playlistId ?? existing?.playlistId,
                playlistName: playlistName ?? existing?.playlistName,
                playlistDescription: playlistDescription ?? existing?.playlistDescription,
                playlistCoverUrl: playlistCoverUrl ?? existing?.playlistCoverUrl,
                serverBaseUrl: cleanBase,
                discreetLockScreen: discreetLockScreen,
                language: language,
                payload: payload,
                status: .pending,
                resolvedDownloadUrl: existing?.resolvedDownloadUrl,
                mimeType: existing?.mimeType,
                etag: existing?.etag,
                receivedBytes: existing?.receivedBytes ?? 0,
                expectedTotalBytes: existing?.expectedTotalBytes ?? 0,
                usingRangeAppend: existing?.usingRangeAppend ?? false,
                rangeAppendBaseOffset: existing?.rangeAppendBaseOffset ?? 0,
                resumeDataFileName: existing?.resumeDataFileName,
                partialFileName: existing?.partialFileName,
                localFileName: existing?.localFileName,
                errorMessage: nil,
                createdAt: existing?.createdAt ?? now,
                updatedAt: now
            )
            queueState.records[offlineId] = record
            if let pid = playlistId, queueState.playlistTotals[pid] == nil {
                queueState.playlistTotals[pid] = 1
                queueState.playlistNotified[pid] = false
            }
            saveQueueStateLocked()
        }

        startOrResumeItem(offlineVideoId: offlineId)
        return offlineId
    }

    func pause(offlineVideoId: String?, playlistId: String?) {
        let targetIds = targetOfflineIds(offlineVideoId: offlineVideoId, playlistId: playlistId)
        guard !targetIds.isEmpty else { return }

        backgroundSession.getAllTasks { [weak self] tasks in
            guard let self = self else { return }
            self.stateQueue.async {
                let targetSet = Set(targetIds)
                for task in tasks {
                    guard let downloadTask = task as? URLSessionDownloadTask,
                          let id = self.offlineId(for: downloadTask),
                          targetSet.contains(id) else { continue }
                    downloadTask.cancel { [weak self] resumeData in
                        guard let self = self else { return }
                        self.stateQueue.async {
                            if let data = resumeData, !data.isEmpty {
                                let name = "\(id).resume"
                                let url = self.resumeDir.appendingPathComponent(name)
                                try? data.write(to: url, options: .atomic)
                                self.queueState.records[id]?.resumeDataFileName = name
                            }
                            if var rec = self.queueState.records[id] {
                                rec.status = .paused
                                rec.updatedAt = self.nowMillis()
                                self.queueState.records[id] = rec
                                self.saveQueueStateLocked()
                                self.emitProgress(rec)
                            }
                        }
                    }
                    self.taskIdToOfflineId.removeValue(forKey: downloadTask.taskIdentifier)
                }

                for id in targetIds {
                    if var rec = self.queueState.records[id],
                       rec.status != .completed && rec.status != .cancelled {
                        rec.status = .paused
                        rec.updatedAt = self.nowMillis()
                        self.queueState.records[id] = rec
                        self.emitProgress(rec)
                    }
                }
                self.saveQueueStateLocked()
            }
        }
    }

    func resume(offlineVideoId: String?, playlistId: String?) {
        let targetIds = targetOfflineIds(offlineVideoId: offlineVideoId, playlistId: playlistId)
        for id in targetIds {
            startOrResumeItem(offlineVideoId: id)
        }
    }

    func cancel(offlineVideoId: String?, playlistId: String?) {
        let targetIds = targetOfflineIds(offlineVideoId: offlineVideoId, playlistId: playlistId)
        guard !targetIds.isEmpty else { return }
        let targetSet = Set(targetIds)

        backgroundSession.getAllTasks { [weak self] tasks in
            guard let self = self else { return }
            for task in tasks {
                if let downloadTask = task as? URLSessionDownloadTask,
                   let id = self.offlineIdSync(for: downloadTask),
                   targetSet.contains(id) {
                    downloadTask.cancel()
                    self.stateQueue.async {
                        self.taskIdToOfflineId.removeValue(forKey: downloadTask.taskIdentifier)
                    }
                }
            }
        }

        stateQueue.sync {
            for id in targetIds {
                removeTempFilesLocked(for: id)
                if var rec = queueState.records[id] {
                    rec.status = .cancelled
                    rec.resumeDataFileName = nil
                    rec.partialFileName = nil
                    rec.usingRangeAppend = false
                    rec.rangeAppendBaseOffset = 0
                    rec.updatedAt = nowMillis()
                    queueState.records[id] = rec
                }
            }
            if let pid = playlistId {
                queueState.playlistNotified[pid] = true
            }
            saveQueueStateLocked()
        }
    }

    func getStatus(offlineVideoId: String?, playlistId: String?) -> [String: Any] {
        return stateQueue.sync {
            let matching = queueState.records.values.filter { rec in
                if let oid = offlineVideoId, !oid.isEmpty, rec.offlineVideoId != oid {
                    return false
                }
                if let pid = playlistId, !pid.isEmpty, rec.playlistId != pid {
                    return false
                }
                return true
            }

            let sorted = matching.sorted { $0.updatedAt > $1.updatedAt }
            var completed = 0
            var failed = 0
            var active = 0
            var paused = 0
            var pending = 0
            var items: [[String: Any]] = []

            for rec in sorted {
                switch rec.status {
                case .completed: completed += 1
                case .failed: failed += 1
                case .downloading, .resolving: active += 1
                case .paused: paused += 1
                case .pending: pending += 1
                case .cancelled: break
                }
                items.append(recordToDictionary(rec))
            }

            return [
                "total": sorted.count,
                "completed": completed,
                "failed": failed,
                "active": active,
                "paused": paused,
                "pending": pending,
                "items": items,
            ]
        }
    }

    func listCompletedManifest() -> [[String: Any]] {
        return stateQueue.sync {
            manifests.map { manifestToDictionary($0) }
        }
    }

    func removeOfflineItem(offlineVideoId: String, playlistId: String?) -> Bool {
        var removed = false
        stateQueue.sync {
            removeTempFilesLocked(for: offlineVideoId)
            if let rec = queueState.records.removeValue(forKey: offlineVideoId) {
                if let localName = rec.localFileName {
                    try? fileManager.removeItem(at: mediaDir.appendingPathComponent(localName))
                }
                removed = true
            }

            var updatedManifests: [PersistedOfflinePlaylistManifest] = []
            for var manifest in manifests {
                if let pid = playlistId, !pid.isEmpty, manifest.id != pid {
                    updatedManifests.append(manifest)
                    continue
                }
                let before = manifest.items.count
                manifest.items.removeAll { $0.offlineVideoId == offlineVideoId }
                if manifest.items.count != before {
                    manifest.updatedAt = nowMillis()
                    removed = true
                }
                if !manifest.items.isEmpty {
                    updatedManifests.append(manifest)
                }
            }

            // Remove final media file if no remaining manifest references it
            let stillReferenced = updatedManifests.contains { manifest in
                manifest.items.contains { $0.offlineVideoId == offlineVideoId }
            }
            if !stillReferenced {
                for ext in ["mp4", "webm", "mov", "gif", "m4v"] {
                    let candidate = mediaDir.appendingPathComponent("\(offlineVideoId).\(ext)")
                    if fileManager.fileExists(atPath: candidate.path) {
                        try? fileManager.removeItem(at: candidate)
                        removed = true
                    }
                }
            }

            manifests = updatedManifests
            saveManifestsLocked()
            saveQueueStateLocked()
        }
        return removed
    }

    // MARK: - Download Execution & Range 206 Resume

    private func startOrResumeItem(offlineVideoId: String) {
        var snapshot: PersistedDownloadRecord?
        var shouldResolve = false

        stateQueue.sync {
            guard var rec = queueState.records[offlineVideoId] else { return }
            if rec.status == .completed {
                return
            }
            if resolvingIds.contains(offlineVideoId) {
                return
            }

            // Check if a background URLSessionDownloadTask is already running
            let alreadyActive = taskIdToOfflineId.values.contains(offlineVideoId)
            if alreadyActive && rec.status == .downloading {
                return
            }

            // Path 1: Resume via URLSessionDownloadTask resumeData
            if let resumeName = rec.resumeDataFileName {
                let resumeUrl = resumeDir.appendingPathComponent(resumeName)
                if let resumeData = try? Data(contentsOf: resumeUrl), !resumeData.isEmpty {
                    try? fileManager.removeItem(at: resumeUrl)
                    rec.resumeDataFileName = nil
                    rec.status = .downloading
                    rec.errorMessage = nil
                    rec.updatedAt = nowMillis()
                    queueState.records[offlineVideoId] = rec
                    saveQueueStateLocked()

                    let task = backgroundSession.downloadTask(withResumeData: resumeData)
                    task.taskDescription = offlineVideoId
                    taskIdToOfflineId[task.taskIdentifier] = offlineVideoId
                    task.resume()
                    emitProgress(rec)
                    return
                }
            }

            // Path 2: Resume via explicit HTTP Range header when we have a resolved URL + partial file
            if let resolvedStr = rec.resolvedDownloadUrl,
               let resolvedUrl = URL(string: resolvedStr),
               let partialName = rec.partialFileName {
                let partialUrl = partialDir.appendingPathComponent(partialName)
                let partialOffset = fileSize(partialUrl)
                if partialOffset > 0 {
                    var req = URLRequest(url: resolvedUrl)
                    req.httpMethod = "GET"
                    req.setValue("bytes=\(partialOffset)-", forHTTPHeaderField: "Range")
                    if let etag = rec.etag, !etag.isEmpty {
                        req.setValue(etag, forHTTPHeaderField: "If-Range")
                    }
                    rec.status = .downloading
                    rec.usingRangeAppend = true
                    rec.rangeAppendBaseOffset = partialOffset
                    rec.receivedBytes = partialOffset
                    rec.errorMessage = nil
                    rec.updatedAt = nowMillis()
                    queueState.records[offlineVideoId] = rec
                    saveQueueStateLocked()

                    let task = backgroundSession.downloadTask(with: req)
                    task.taskDescription = offlineVideoId
                    taskIdToOfflineId[task.taskIdentifier] = offlineVideoId
                    task.resume()
                    emitProgress(rec)
                    return
                }
            }

            // Path 3: Already have a resolved URL without partial bytes -> download fresh
            if let resolvedStr = rec.resolvedDownloadUrl, let resolvedUrl = URL(string: resolvedStr) {
                var req = URLRequest(url: resolvedUrl)
                req.httpMethod = "GET"
                rec.status = .downloading
                rec.usingRangeAppend = false
                rec.rangeAppendBaseOffset = 0
                rec.errorMessage = nil
                rec.updatedAt = nowMillis()
                queueState.records[offlineVideoId] = rec
                saveQueueStateLocked()

                let task = backgroundSession.downloadTask(with: req)
                task.taskDescription = offlineVideoId
                taskIdToOfflineId[task.taskIdentifier] = offlineVideoId
                task.resume()
                emitProgress(rec)
                return
            }

            // Path 4: Resolve via POST /api/profile-hub/timeline/resolve-offline-video
            rec.status = .resolving
            rec.errorMessage = nil
            rec.updatedAt = nowMillis()
            queueState.records[offlineVideoId] = rec
            resolvingIds.insert(offlineVideoId)
            saveQueueStateLocked()
            snapshot = rec
            shouldResolve = true
        }

        if shouldResolve, let record = snapshot {
            resolveAndEnqueueDownload(record: record)
        }
    }

    private func resolveAndEnqueueDownload(record: PersistedDownloadRecord) {
        let offlineId = record.offlineVideoId
        guard let endpoint = URL(string: "\(record.serverBaseUrl)/api/profile-hub/timeline/resolve-offline-video") else {
            markFailed(offlineVideoId: offlineId, error: "invalid_server_base_url")
            return
        }

        let unwrappedStream = unwrapProxyStreamUrl(record.payload.streamUrl)
        let pageUrl = nonEmpty(record.payload.sourceUrl) ?? unwrappedStream ?? ""
        let streamForApi: String? = {
            guard let s = unwrappedStream, s.lowercased().hasPrefix("https://") else { return nil }
            return s
        }()

        let bodyPayload = ResolveOfflineVideoRequest(
            profile_url: nonEmpty(record.payload.creatorUrl) ?? pageUrl,
            profile_name: nonEmpty(record.payload.creatorName) ?? nonEmpty(record.payload.creatorHandle) ?? "Creator",
            video_url: pageUrl,
            video_id: nonEmpty(record.payload.id) ?? offlineId,
            title: record.payload.title,
            thumbnail_url: nonEmpty(record.payload.thumbnailUrl),
            stream_url: streamForApi
        )

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        do {
            request.httpBody = try JSONEncoder().encode(bodyPayload)
        } catch {
            markFailed(offlineVideoId: offlineId, error: "resolve_encode_failed")
            return
        }

        let task = resolveSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            self.stateQueue.async {
                self.resolvingIds.remove(offlineId)
                guard var rec = self.queueState.records[offlineId] else { return }
                if rec.status == .paused || rec.status == .cancelled {
                    return
                }
                if let error = error {
                    self.markFailedLocked(record: &rec, error: error.localizedDescription)
                    return
                }
                let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
                guard (200...299).contains(statusCode), let data = data else {
                    self.markFailedLocked(record: &rec, error: "resolve_offline_http_\(statusCode)")
                    return
                }
                guard let resolved = try? JSONDecoder().decode(ResolveOfflineVideoResponse.self, from: data),
                      let proxyPath = resolved.proxy_url, !proxyPath.isEmpty else {
                    self.markFailedLocked(record: &rec, error: "video_stream_unresolved")
                    return
                }

                let absoluteDownloadUrl = proxyPath.lowercased().hasPrefix("http")
                    ? proxyPath
                    : "\(rec.serverBaseUrl)\(proxyPath.hasPrefix("/") ? "" : "/")\(proxyPath)"

                guard let downloadUrl = URL(string: absoluteDownloadUrl) else {
                    self.markFailedLocked(record: &rec, error: "invalid_download_url")
                    return
                }

                rec.resolvedDownloadUrl = absoluteDownloadUrl
                rec.mimeType = resolved.mime_type ?? "video/mp4"
                rec.status = .downloading
                rec.usingRangeAppend = false
                rec.rangeAppendBaseOffset = 0
                rec.errorMessage = nil
                rec.updatedAt = self.nowMillis()
                self.queueState.records[offlineId] = rec
                self.saveQueueStateLocked()

                var downloadReq = URLRequest(url: downloadUrl)
                downloadReq.httpMethod = "GET"
                let downloadTask = self.backgroundSession.downloadTask(with: downloadReq)
                downloadTask.taskDescription = offlineId
                self.taskIdToOfflineId[downloadTask.taskIdentifier] = offlineId
                downloadTask.resume()
                self.emitProgress(rec)
            }
        }
        task.resume()
    }

    // MARK: - URLSessionDownloadDelegate

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        let taskId = downloadTask.taskIdentifier
        stateQueue.async {
            guard let offlineId = self.offlineId(for: downloadTask),
                  var rec = self.queueState.records[offlineId] else { return }

            let baseOffset = rec.usingRangeAppend ? rec.rangeAppendBaseOffset : 0
            rec.receivedBytes = baseOffset + totalBytesWritten
            if totalBytesExpectedToWrite > 0 {
                rec.expectedTotalBytes = baseOffset + totalBytesExpectedToWrite
            } else if let httpRes = downloadTask.response as? HTTPURLResponse,
                      let estStr = httpRes.value(forHTTPHeaderField: "X-ImageX-Estimated-Size"),
                      let est = Int64(estStr), est > 0 {
                rec.expectedTotalBytes = est
            }
            if let httpRes = downloadTask.response as? HTTPURLResponse,
               let etag = httpRes.value(forHTTPHeaderField: "ETag"), !etag.isEmpty {
                rec.etag = etag
            }
            rec.status = .downloading
            rec.updatedAt = self.nowMillis()
            self.queueState.records[offlineId] = rec
            self.taskIdToOfflineId[taskId] = offlineId

            let now = Date().timeIntervalSince1970
            let prev = self.lastProgressEmitAt[offlineId] ?? 0
            if now - prev >= 0.25 || (rec.expectedTotalBytes > 0 && rec.receivedBytes >= rec.expectedTotalBytes) {
                self.lastProgressEmitAt[offlineId] = now
                self.emitProgress(rec)
            }
        }
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        // IMPORTANT: Move or consume `location` synchronously before returning from this delegate method.
        let statusCode = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 200
        let contentType = (downloadTask.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Type") ?? ""
        let etag = (downloadTask.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "ETag")
        let offlineId = offlineIdSync(for: downloadTask)

        guard let id = offlineId else { return }

        if !(200...299).contains(statusCode) {
            stateQueue.sync {
                if var rec = queueState.records[id] {
                    markFailedLocked(record: &rec, error: "video_download_http_\(statusCode)")
                }
            }
            return
        }

        stateQueue.sync {
            guard var rec = queueState.records[id] else { return }
            if let etag = etag, !etag.isEmpty {
                rec.etag = etag
            }

            let ext = fileExtension(mimeType: rec.mimeType ?? contentType, kind: rec.payload.kind)
            let localFileName = "\(id).\(ext)"
            let destinationUrl = mediaDir.appendingPathComponent(localFileName)

            do {
                if rec.usingRangeAppend, statusCode == 206, let partialName = rec.partialFileName {
                    let partialUrl = partialDir.appendingPathComponent(partialName)
                    if fileManager.fileExists(atPath: partialUrl.path) {
                        try appendFile(from: location, to: partialUrl)
                        if fileManager.fileExists(atPath: destinationUrl.path) {
                            try fileManager.removeItem(at: destinationUrl)
                        }
                        try fileManager.moveItem(at: partialUrl, to: destinationUrl)
                    } else {
                        try replaceFile(from: location, to: destinationUrl)
                    }
                } else {
                    try replaceFile(from: location, to: destinationUrl)
                }

                removeTempFilesLocked(for: id)
                let finalSize = fileSize(destinationUrl)
                rec.localFileName = localFileName
                rec.receivedBytes = finalSize
                rec.expectedTotalBytes = finalSize
                rec.usingRangeAppend = false
                rec.rangeAppendBaseOffset = 0
                rec.partialFileName = nil
                rec.resumeDataFileName = nil
                rec.status = .completed
                rec.errorMessage = nil
                rec.updatedAt = nowMillis()
                queueState.records[id] = rec
                taskIdToOfflineId.removeValue(forKey: downloadTask.taskIdentifier)

                upsertManifestLocked(record: rec, localFileName: localFileName, fileSizeBytes: finalSize)
                saveQueueStateLocked()

                emitEvent("downloadCompleted", [
                    "offlineVideoId": rec.offlineVideoId,
                    "playlistId": rec.playlistId as Any,
                    "title": rec.payload.title,
                    "localFileName": localFileName,
                    "fileSizeBytes": finalSize,
                    "mimeType": rec.mimeType ?? "video/mp4",
                ])

                checkPlaylistCompletionLocked(playlistId: rec.playlistId)
            } catch {
                markFailedLocked(record: &rec, error: "file_move_failed: \(error.localizedDescription)")
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error = error else { return }
        let nsError = error as NSError
        let taskId = task.taskIdentifier

        stateQueue.async {
            guard let downloadTask = task as? URLSessionDownloadTask,
                  let offlineId = self.offlineId(for: downloadTask),
                  var rec = self.queueState.records[offlineId] else { return }

            self.taskIdToOfflineId.removeValue(forKey: taskId)

            // Ignore manual cancel / pause transitions
            if rec.status == .paused || rec.status == .cancelled || rec.status == .completed {
                return
            }

            // Persist URLSession resumeData for seamless Range 206 continuation
            if let resumeData = nsError.userInfo[NSURLSessionDownloadTaskResumeData] as? Data,
               !resumeData.isEmpty {
                let name = "\(offlineId).resume"
                let resumeUrl = self.resumeDir.appendingPathComponent(name)
                try? resumeData.write(to: resumeUrl, options: .atomic)
                rec.resumeDataFileName = name
            }

            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
                return
            }

            self.markFailedLocked(record: &rec, error: error.localizedDescription)
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let identifier = session.configuration.identifier ?? Self.sessionIdentifier
        completionLock.lock()
        let handler = backgroundCompletionHandlers.removeValue(forKey: identifier)
        completionLock.unlock()

        if let handler = handler {
            DispatchQueue.main.async {
                handler()
            }
        }
    }

    // MARK: - Notifications (UNUserNotificationCenter)

    private func checkPlaylistCompletionLocked(playlistId: String?) {
        guard let pid = playlistId, !pid.isEmpty else { return }
        if queueState.playlistNotified[pid] == true { return }

        let records = queueState.records.values.filter { $0.playlistId == pid && $0.status != .cancelled }
        guard !records.isEmpty else { return }

        let pendingOrActive = records.filter {
            $0.status == .pending || $0.status == .resolving || $0.status == .downloading || $0.status == .paused
        }.count
        guard pendingOrActive == 0 else { return }

        let completedCount = records.filter { $0.status == .completed }.count
        let failedCount = records.filter { $0.status == .failed }.count
        let total = queueState.playlistTotals[pid] ?? records.count
        let sample = records[0]
        let isEn = sample.language.lowercased().hasPrefix("en")
        let discreet = sample.discreetLockScreen
        let playlistName = sample.playlistName ?? "Playlist"

        queueState.playlistNotified[pid] = true
        saveQueueStateLocked()

        emitEvent("playlistCompleted", [
            "playlistId": pid,
            "name": playlistName,
            "completed": completedCount,
            "failed": failedCount,
            "total": total,
        ])

        let (title, body) = buildNotificationCopy(
            isEn: isEn,
            discreet: discreet,
            playlistName: playlistName,
            completed: completedCount,
            failed: failedCount,
            total: total
        )
        postLocalNotification(identifier: "imagex-playlist-\(pid)", title: title, body: body)
    }

    private func buildNotificationCopy(
        isEn: Bool,
        discreet: Bool,
        playlistName: String,
        completed: Int,
        failed: Int,
        total: Int
    ) -> (String, String) {
        if discreet {
            if failed == 0 {
                return isEn
                    ? ("IMAGEX", "Offline collection ready (\(completed)/\(total)).")
                    : ("IMAGEX", "Coleção offline pronta (\(completed)/\(total)).")
            }
            if completed > 0 {
                return isEn
                    ? ("IMAGEX", "Offline sync finished (\(completed)/\(total) saved).")
                    : ("IMAGEX", "Sincronização offline concluída (\(completed)/\(total) salvos).")
            }
            return isEn
                ? ("IMAGEX", "An offline download could not be completed.")
                : ("IMAGEX", "Não foi possível concluir um download offline.")
        }

        if failed == 0 {
            return isEn
                ? ("Playlist saved offline", "\"\(playlistName)\" (\(completed)/\(total)) is ready offline.")
                : ("Playlist salva offline", "\"\(playlistName)\" (\(completed)/\(total)) está pronta offline.")
        }
        if completed > 0 {
            return isEn
                ? ("Playlist partially saved", "\"\(playlistName)\": \(completed) of \(total) saved (\(failed) failed).")
                : ("Playlist salva parcialmente", "\"\(playlistName)\": \(completed) de \(total) salvos (\(failed) falharam).")
        }
        return isEn
            ? ("Failed to save playlist offline", "\"\(playlistName)\": could not save videos (\(failed) failed).")
            : ("Falha ao salvar playlist offline", "\"\(playlistName)\": não foi possível salvar os vídeos (\(failed) falharam).")
    }

    private func postLocalNotification(identifier: String, title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default

        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
    }

    // MARK: - Helpers & Persistence

    private func markFailed(offlineVideoId: String, error: String) {
        stateQueue.async {
            self.resolvingIds.remove(offlineVideoId)
            guard var rec = self.queueState.records[offlineVideoId] else { return }
            self.markFailedLocked(record: &rec, error: error)
        }
    }

    private func markFailedLocked(record: inout PersistedDownloadRecord, error: String) {
        record.status = .failed
        record.errorMessage = error
        record.updatedAt = nowMillis()
        queueState.records[record.offlineVideoId] = record
        saveQueueStateLocked()

        emitEvent("downloadFailed", [
            "offlineVideoId": record.offlineVideoId,
            "playlistId": record.playlistId as Any,
            "title": record.discreetLockScreen ? "" : record.payload.title,
            "error": error,
        ])

        checkPlaylistCompletionLocked(playlistId: record.playlistId)
    }

    private func emitProgress(_ rec: PersistedDownloadRecord) {
        let percent: Int = {
            guard rec.expectedTotalBytes > 0 else { return rec.status == .completed ? 100 : 0 }
            let ratio = Double(rec.receivedBytes) / Double(rec.expectedTotalBytes)
            return max(0, min(100, Int((ratio * 100.0).rounded())))
        }()

        emitEvent("downloadProgress", [
            "offlineVideoId": rec.offlineVideoId,
            "playlistId": rec.playlistId as Any,
            "status": rec.status.rawValue,
            "receivedBytes": rec.receivedBytes,
            "expectedTotalBytes": rec.expectedTotalBytes,
            "percent": percent,
            "title": rec.payload.title,
        ])
    }

    private func emitEvent(_ name: String, _ payload: [String: Any]) {
        completionLock.lock()
        let emitter = eventEmitter
        completionLock.unlock()
        guard let emitter = emitter else { return }
        DispatchQueue.main.async {
            emitter(name, payload)
        }
    }

    private func upsertManifestLocked(record: PersistedDownloadRecord, localFileName: String, fileSizeBytes: Int64) {
        guard let pid = record.playlistId, !pid.isEmpty else { return }
        let entry = PersistedOfflineItem(
            key: record.payload.key,
            id: record.payload.id,
            offlineVideoId: record.offlineVideoId,
            kind: record.payload.kind,
            title: record.payload.title,
            thumbnailUrl: record.payload.thumbnailUrl,
            sourceUrl: record.payload.sourceUrl,
            creatorName: record.payload.creatorName,
            creatorHandle: record.payload.creatorHandle,
            creatorAvatar: record.payload.creatorAvatar,
            creatorUrl: record.payload.creatorUrl,
            platform: record.payload.platform,
            duration: record.payload.duration,
            resolution: record.payload.resolution,
            savedAt: nowMillis(),
            localFileName: localFileName,
            mimeType: record.mimeType ?? "video/mp4",
            fileSizeBytes: fileSizeBytes
        )

        if let idx = manifests.firstIndex(where: { $0.id == pid }) {
            var existing = manifests[idx]
            existing.items.removeAll { $0.key == entry.key || $0.offlineVideoId == entry.offlineVideoId }
            existing.items.insert(entry, at: 0)
            existing.name = nonEmpty(record.playlistName) ?? existing.name
            existing.description = record.playlistDescription ?? existing.description
            existing.coverUrl = nonEmpty(record.playlistCoverUrl) ?? existing.coverUrl
            existing.updatedAt = nowMillis()
            manifests[idx] = existing
        } else {
            manifests.insert(
                PersistedOfflinePlaylistManifest(
                    id: pid,
                    name: nonEmpty(record.playlistName) ?? "Playlist",
                    description: record.playlistDescription ?? "",
                    coverUrl: record.playlistCoverUrl ?? record.payload.thumbnailUrl ?? "",
                    updatedAt: nowMillis(),
                    items: [entry]
                ),
                at: 0
            )
        }
        saveManifestsLocked()
    }

    private func targetOfflineIds(offlineVideoId: String?, playlistId: String?) -> [String] {
        return stateQueue.sync {
            if let oid = offlineVideoId, !oid.isEmpty {
                return queueState.records[oid] != nil ? [oid] : []
            }
            if let pid = playlistId, !pid.isEmpty {
                return queueState.records.values.filter { $0.playlistId == pid }.map { $0.offlineVideoId }
            }
            return Array(queueState.records.keys)
        }
    }

    private func reattachExistingTasks() {
        backgroundSession.getAllTasks { [weak self] tasks in
            guard let self = self else { return }
            self.stateQueue.async {
                for task in tasks {
                    if let id = task.taskDescription, !id.isEmpty {
                        self.taskIdToOfflineId[task.taskIdentifier] = id
                    }
                }
            }
        }
    }

    private func offlineId(for task: URLSessionTask) -> String? {
        return taskIdToOfflineId[task.taskIdentifier] ?? nonEmpty(task.taskDescription)
    }

    private func offlineIdSync(for task: URLSessionTask) -> String? {
        return stateQueue.sync {
            taskIdToOfflineId[task.taskIdentifier] ?? nonEmpty(task.taskDescription)
        }
    }

    private func ensureDirectories() {
        for dir in [rootDir, mediaDir, partialDir, resumeDir] {
            try? fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        // Keep downloaded offline media out of iCloud backups.
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableRoot = rootDir
        try? mutableRoot.setResourceValues(values)
    }

    private func loadStateLocked() {
        if let qData = try? Data(contentsOf: queueFileUrl),
           let decoded = try? JSONDecoder().decode(PersistedQueueState.self, from: qData) {
            queueState = decoded
        }
        if let mData = try? Data(contentsOf: manifestFileUrl),
           let decoded = try? JSONDecoder().decode([PersistedOfflinePlaylistManifest].self, from: mData) {
            manifests = decoded
        }
    }

    private func saveQueueStateLocked() {
        guard let data = try? JSONEncoder().encode(queueState) else { return }
        try? data.write(to: queueFileUrl, options: .atomic)
    }

    private func saveManifestsLocked() {
        guard let data = try? JSONEncoder().encode(manifests) else { return }
        try? data.write(to: manifestFileUrl, options: .atomic)
    }

    private func removeTempFilesLocked(for offlineVideoId: String) {
        let resumeUrl = resumeDir.appendingPathComponent("\(offlineVideoId).resume")
        if fileManager.fileExists(atPath: resumeUrl.path) {
            try? fileManager.removeItem(at: resumeUrl)
        }
        if let partialName = queueState.records[offlineVideoId]?.partialFileName {
            let partialUrl = partialDir.appendingPathComponent(partialName)
            if fileManager.fileExists(atPath: partialUrl.path) {
                try? fileManager.removeItem(at: partialUrl)
            }
        }
    }

    private func replaceFile(from source: URL, to destination: URL) throws {
        if fileManager.fileExists(atPath: destination.path) {
            try fileManager.removeItem(at: destination)
        }
        try fileManager.moveItem(at: source, to: destination)
    }

    private func appendFile(from source: URL, to destination: URL) throws {
        let readHandle = try FileHandle(forReadingFrom: source)
        defer { try? readHandle.close() }
        let writeHandle = try FileHandle(forWritingTo: destination)
        defer { try? writeHandle.close() }
        try writeHandle.seekToEnd()
        while autoreleasepool(invoking: {
            let chunk = readHandle.readData(ofLength: 65536)
            if chunk.isEmpty { return false }
            writeHandle.write(chunk)
            return true
        }) {}
    }

    private func fileSize(_ url: URL) -> Int64 {
        guard let attrs = try? fileManager.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else { return 0 }
        return size.int64Value
    }

    private func fileExtension(mimeType: String, kind: String) -> String {
        if kind == "gif" || mimeType.lowercased().contains("gif") { return "gif" }
        if mimeType.lowercased().contains("webm") { return "webm" }
        if mimeType.lowercased().contains("quicktime") { return "mov" }
        return "mp4"
    }

    private func normalizeBaseUrl(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        return trimmed
    }

    private func unwrapProxyStreamUrl(_ raw: String?) -> String? {
        guard var current = nonEmpty(raw) else { return nil }
        for _ in 0..<4 {
            guard current.hasPrefix("/api/proxy-video-stream"),
                  let comps = URLComponents(string: "http://localhost\(current)"),
                  let inner = comps.queryItems?.first(where: { $0.name == "url" })?.value,
                  !inner.isEmpty else {
                break
            }
            current = inner
        }
        return current
    }

    private func parseItemPayload(_ raw: [String: Any]) -> PersistedDownloadItemPayload? {
        guard let offlineVideoId = nonEmpty(raw["offlineVideoId"] as? String) else { return nil }
        let kind = nonEmpty(raw["kind"] as? String) ?? "video"
        guard kind == "video" || kind == "gif" else { return nil }
        let id = nonEmpty(raw["id"] as? String) ?? offlineVideoId
        let key = nonEmpty(raw["key"] as? String) ?? offlineVideoId
        let title = (raw["title"] as? String) ?? ""

        return PersistedDownloadItemPayload(
            key: key,
            id: id,
            offlineVideoId: offlineVideoId,
            kind: kind,
            title: title,
            sourceUrl: nonEmpty(raw["sourceUrl"] as? String),
            thumbnailUrl: nonEmpty(raw["thumbnailUrl"] as? String),
            streamUrl: nonEmpty(raw["streamUrl"] as? String),
            creatorName: nonEmpty(raw["creatorName"] as? String),
            creatorHandle: nonEmpty(raw["creatorHandle"] as? String),
            creatorAvatar: nonEmpty(raw["creatorAvatar"] as? String),
            creatorUrl: nonEmpty(raw["creatorUrl"] as? String),
            platform: nonEmpty(raw["platform"] as? String),
            duration: nonEmpty(raw["duration"] as? String),
            resolution: nonEmpty(raw["resolution"] as? String)
        )
    }

    private func recordToDictionary(_ rec: PersistedDownloadRecord) -> [String: Any] {
        let percent: Int = {
            guard rec.expectedTotalBytes > 0 else { return rec.status == .completed ? 100 : 0 }
            let ratio = Double(rec.receivedBytes) / Double(rec.expectedTotalBytes)
            return max(0, min(100, Int((ratio * 100.0).rounded())))
        }()
        var dict: [String: Any] = [
            "offlineVideoId": rec.offlineVideoId,
            "status": rec.status.rawValue,
            "title": rec.payload.title,
            "receivedBytes": rec.receivedBytes,
            "expectedTotalBytes": rec.expectedTotalBytes,
            "percent": percent,
            "createdAt": rec.createdAt,
            "updatedAt": rec.updatedAt,
        ]
        if let pid = rec.playlistId { dict["playlistId"] = pid }
        if let localName = rec.localFileName { dict["localFileName"] = localName }
        if let mimeType = rec.mimeType { dict["mimeType"] = mimeType }
        if let err = rec.errorMessage { dict["error"] = err }
        return dict
    }

    private func manifestToDictionary(_ manifest: PersistedOfflinePlaylistManifest) -> [String: Any] {
        let items: [[String: Any]] = manifest.items.map { item in
            var d: [String: Any] = [
                "key": item.key,
                "id": item.id,
                "offlineVideoId": item.offlineVideoId,
                "kind": item.kind,
                "title": item.title,
                "savedAt": item.savedAt,
                "localFileName": item.localFileName,
                "mimeType": item.mimeType,
                "fileSizeBytes": item.fileSizeBytes,
            ]
            if let v = item.thumbnailUrl { d["thumbnailUrl"] = v }
            if let v = item.sourceUrl { d["sourceUrl"] = v }
            if let v = item.creatorName { d["creatorName"] = v }
            if let v = item.creatorHandle { d["creatorHandle"] = v }
            if let v = item.creatorAvatar { d["creatorAvatar"] = v }
            if let v = item.creatorUrl { d["creatorUrl"] = v }
            if let v = item.platform { d["platform"] = v }
            if let v = item.duration { d["duration"] = v }
            if let v = item.resolution { d["resolution"] = v }
            return d
        }
        return [
            "id": manifest.id,
            "name": manifest.name,
            "description": manifest.description,
            "coverUrl": manifest.coverUrl,
            "updatedAt": manifest.updatedAt,
            "items": items,
        ]
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func nowMillis() -> Int64 {
        return Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
    }
}

// MARK: - Capacitor Plugin Bridge

@objc(BackgroundDownloadPlugin)
public class BackgroundDownloadPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ImageXBackgroundDownloadPlugin"
    public let jsName = "ImageXBackgroundDownload"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "enqueuePlaylistDownloads", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enqueueItemDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pauseDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resumeDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDownloadStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listCompletedManifest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeOfflineItem", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotificationPermission", returnType: CAPPluginReturnPromise),
    ]

    /// Entry point invoked from `AppDelegate.application(_:handleEventsForBackgroundURLSession:completionHandler:)`.
    public static func handleEventsForBackgroundURLSession(
        identifier: String,
        completionHandler: @escaping () -> Void
    ) {
        ImageXBackgroundDownloadManager.shared.attachBackgroundSessionCompletion(
            identifier: identifier,
            completionHandler: completionHandler
        )
    }

    public override func load() {
        super.load()
        ImageXBackgroundDownloadManager.shared.setEventEmitter { [weak self] eventName, payload in
            self?.notifyListeners(eventName, data: payload)
        }
    }

    @objc func enqueuePlaylistDownloads(_ call: CAPPluginCall) {
        guard let playlistId = call.getString("playlistId"), !playlistId.isEmpty else {
            call.reject("missing_playlist_id")
            return
        }
        guard let serverBaseUrl = call.getString("serverBaseUrl"), !serverBaseUrl.isEmpty else {
            call.reject("missing_server_base_url")
            return
        }
        let name = call.getString("name") ?? "Playlist"
        let description = call.getString("description") ?? ""
        let coverUrl = call.getString("coverUrl") ?? ""
        let discreetLockScreen = call.getBool("discreetLockScreen") ?? false
        let language = call.getString("language") ?? "pt-BR"
        let rawItems = call.getArray("items", [String: Any].self) ?? []

        let enqueuedIds = ImageXBackgroundDownloadManager.shared.enqueuePlaylist(
            playlistId: playlistId,
            name: name,
            description: description,
            coverUrl: coverUrl,
            items: rawItems,
            serverBaseUrl: serverBaseUrl,
            discreetLockScreen: discreetLockScreen,
            language: language
        )
        call.resolve([
            "playlistId": playlistId,
            "enqueuedIds": enqueuedIds,
            "count": enqueuedIds.count,
        ])
    }

    @objc func enqueueItemDownload(_ call: CAPPluginCall) {
        guard let serverBaseUrl = call.getString("serverBaseUrl"), !serverBaseUrl.isEmpty else {
            call.reject("missing_server_base_url")
            return
        }
        guard let rawItem = call.getObject("item") else {
            call.reject("missing_item")
            return
        }
        let playlistId = call.getString("playlistId")
        let playlistName = call.getString("playlistName")
        let playlistDescription = call.getString("playlistDescription")
        let playlistCoverUrl = call.getString("playlistCoverUrl")
        let discreetLockScreen = call.getBool("discreetLockScreen") ?? false
        let language = call.getString("language") ?? "pt-BR"

        guard let offlineVideoId = ImageXBackgroundDownloadManager.shared.enqueueItem(
            rawItem: rawItem,
            playlistId: playlistId,
            playlistName: playlistName,
            playlistDescription: playlistDescription,
            playlistCoverUrl: playlistCoverUrl,
            serverBaseUrl: serverBaseUrl,
            discreetLockScreen: discreetLockScreen,
            language: language
        ) else {
            call.reject("invalid_item_payload")
            return
        }

        call.resolve([
            "offlineVideoId": offlineVideoId,
            "playlistId": playlistId as Any,
        ])
    }

    @objc func pauseDownload(_ call: CAPPluginCall) {
        ImageXBackgroundDownloadManager.shared.pause(
            offlineVideoId: call.getString("offlineVideoId"),
            playlistId: call.getString("playlistId")
        )
        call.resolve(["ok": true])
    }

    @objc func resumeDownload(_ call: CAPPluginCall) {
        ImageXBackgroundDownloadManager.shared.resume(
            offlineVideoId: call.getString("offlineVideoId"),
            playlistId: call.getString("playlistId")
        )
        call.resolve(["ok": true])
    }

    @objc func cancelDownload(_ call: CAPPluginCall) {
        ImageXBackgroundDownloadManager.shared.cancel(
            offlineVideoId: call.getString("offlineVideoId"),
            playlistId: call.getString("playlistId")
        )
        call.resolve(["ok": true])
    }

    @objc func getDownloadStatus(_ call: CAPPluginCall) {
        let status = ImageXBackgroundDownloadManager.shared.getStatus(
            offlineVideoId: call.getString("offlineVideoId"),
            playlistId: call.getString("playlistId")
        )
        call.resolve(status)
    }

    @objc func listCompletedManifest(_ call: CAPPluginCall) {
        let playlists = ImageXBackgroundDownloadManager.shared.listCompletedManifest()
        call.resolve(["playlists": playlists])
    }

    @objc func removeOfflineItem(_ call: CAPPluginCall) {
        guard let offlineVideoId = call.getString("offlineVideoId"), !offlineVideoId.isEmpty else {
            call.reject("missing_offline_video_id")
            return
        }
        let removed = ImageXBackgroundDownloadManager.shared.removeOfflineItem(
            offlineVideoId: offlineVideoId,
            playlistId: call.getString("playlistId")
        )
        call.resolve(["removed": removed, "offlineVideoId": offlineVideoId])
    }

    @objc func requestNotificationPermission(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .badge, .sound]) { granted, error in
            if let error = error {
                call.reject("notification_permission_error", error.localizedDescription, error)
                return
            }
            center.getNotificationSettings { settings in
                let status: String
                switch settings.authorizationStatus {
                case .authorized: status = "granted"
                case .provisional: status = "provisional"
                case .ephemeral: status = "ephemeral"
                case .denied: status = "denied"
                case .notDetermined: status = "prompt"
                @unknown default: status = "unknown"
                }
                call.resolve([
                    "granted": granted,
                    "status": status,
                ])
            }
        }
    }
}
