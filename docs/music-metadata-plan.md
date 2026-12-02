# Music metadata: implementation notes

Research (2026-12-01). This is a proposed contract, not a list of implemented features.

## Library fields and identity

| Priority | Fields | Why |
| --- | --- | --- |
| First | Title, track artist credit(s), album, album artist, disc/track order, duration, cover | Display a useful queue and group compilations under one album without miscrediting tracks. |
| Next | Release year/date, original release date if available, genre, version/disambiguation | Browsing and distinguishing editions, live versions and remasters. Do not infer a year from import or upload date. |
| Matching | ISRC and MusicBrainz recording, release and release-track IDs when available; provider ID and field provenance | A recording can be on multiple releases. A recording identifier must not overwrite a particular release's cover or disc/track position. Playlist position stays independent. |
| Optional | Plain and timed lyrics with language/source, explicit advisory if authoritative, credits, ReplayGain | These help lyrics display, safety and listening polish, but none should block playback. Missing advisory is not proof of safe content. |

## Acquisition and verification

1. Read the user's embedded MP3/FLAC tags first. Keep fields optional, original media untouched, and user edits separate. Preserve ordered multi-artist credits when the format identifies them; do not split artist names blindly. Do not treat an arbitrary comment as an ISRC.
2. For missing cover, prefer the cover embedded in the file, then optional exact-release lookups. Treat a video thumbnail as a separate asset, not album art. Inspect size/type, store validated raster data separately, and use the same content-safety checks as the track when delivering it.
3. Enrich optionally from MusicBrainz using known identifiers or a confident match. A title/artist-only tie must remain unresolved. Keep provider, trust and date of retrieval internally; show the source when helpful. The underlying audio, the recording and its release/edition are different entities.
4. Lyrics: use embedded or user-supplied text, or a source authorized to provide it. Keep timed and plain lyrics separate; offer a no-lyrics state for instrumentals or missing data. MusicBrainz does not supply lyrics itself.
5. YouTube Data API playlist items provide video title, position, video/channel identity and thumbnail. Do not equate the channel to recording artist or thumbnail to cover. Import metadata and local/authorized playback are separate capabilities.
6. Test cover present/absent/oversize; lyrics plain/timed/missing; artist collaborations and compilation album artist; multiple discs; two album editions with same name; a remaster sharing title; deliberately missing fields; and repeat entries/reloads. Use real tracks and a controlled tag fixture for cases their original tags do not contain.

Sources:
- https://picard-docs.musicbrainz.org/en/latest/appendices/tag_mapping.html
- https://picard-docs.musicbrainz.org/en/latest/variables/tags_basic.html
- https://musicbrainz.org/doc/MusicBrainz_Database/Schema
- https://musicbrainz.org/doc/Cover_Art_Archive/API
- https://www.rfc-editor.org/rfc/rfc9639.html
- https://developers.google.com/youtube/v3/docs/playlistItems

## Direct source preview (experimental)

The loopback-only Music Lab now accepts a YouTube or YouTube Music playlist
link at POST /api/music/youtube/preview. It uses the public YouTube Data API
over HTTPS and the server-only IMAGEX_YOUTUBE_DATA_API_KEY environment
variable. The response is not saved. It includes the playlist title and
ordered item references, keeping repeated videos as separate entries.
The source title, channel and thumbnail are explicitly video metadata.
A capped preview reports when pages are left. No audio is downloaded or
streamed, and it neither downloads captions nor guesses music credits.
Safe Mode blocks the request; the origin and network guards are unchanged.

Verified with simulated API pages and real local integration tests. A live
Google request still requires a configured key. No key is bundled. The
preview is not yet connected to the frontend or to playlist saving.

## Offline export from a completed local download (experimental)

The new loopback-only POST /api/music/offline/videos/{video_id} accepts only
an existing saved video ID, checks the normal video rules and checks the
Music Lab's Safe Mode before conversion and again before delivery. It
resolves files within the video library and uses the existing bundled FFmpeg
with only local file protocols. It returns a tagged MP3 attachment without
changing the video or sending the media to any server. It does not generate
a cover from video frames, create an extra catalog entry, or call a second
download engine. At most one conversion runs at a time.

The export copies recognized source tags and can fill a missing title or
track artist from exactly one matching MusicBrainz recording, using an ISRC
found in the source. The lookup is off unless the operator configures
IMAGEX_MUSICBRAINZ_USER_AGENT. It sends only the ISRC and never blocks the
export on lookup failure. It cannot identify a recording from the channel
name, does not pick an arbitrary album edition, and does not fetch cover
art or lyrics online. Embedded tags are used where present; the test lyric
was verified by re-reading through FFprobe, not by a third-party player.

Windows validation: a disposable MP4 made with the real CC BY 4.0 recording
Carefree by Kevin MacLeod was converted using the bundled FFmpeg 7.1.
The MP3 decoded successfully and kept title, artist, album, genre and year;
the MP4's content hash was unchanged. A controlled audio fixture separately
verified carry-through of an embedded image and text. Route tests use a
disposable library and stubbed video ID lookup; the MusicBrainz response was
simulated. The Playlists UI and a fresh YouTube-link-to-file run are not
wired to this export. Packaged EXE, Android and iPhone are not verified.

## YouTube link to Music Lab (experimental)

- Timeline Playlists -> Music -> YouTube offline accepts a single public video
  or an ordered playlist preview. Single tracks save as local MP3; playlist
  save downloads serially, preserves repeated entries and saves the playlist
  only after every requested entry succeeds. Completed tracks remain in the
  local library if the batch fails. Export saves a named file separately.
- The public audio path uses the existing yt-dlp dependency without browser
  impersonation, session cookies, or fallbacks around access restrictions.
  It stages only the audio stream and passes it to the existing ffmpeg
  tagging and transactional local importer. It does not alter the video
  downloader's existing behavior or the main library. Safe Mode and loopback
  origin checks still apply before acquiring, before persisting and on read.
- The playlist preview uses the configured official API when available and
  otherwise reads up to 50 entries from the public playlist. The downloader
  uses music-specific source fields where provided; otherwise a video title
  is a fallback title, not a verified musical credit. Online artwork and
  lyrics are not downloaded.
- In Windows an isolated production router downloaded the public CC BY
  3.0 Blender video Big Buck Bunny, converted the audio, registered the
  track and returned a 12,496,303-byte named MP3 attachment. This did not
  download or validate the commercial Thriller album. No user library or
  release was modified.
