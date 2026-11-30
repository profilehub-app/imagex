# Publishing Developer Announcements (`announcements.json`)

ImageX polls `https://raw.githubusercontent.com/<repo>/main/announcements.json` anonymously (with `ETag` caching and zero user tracking) every 6 hours and on startup.

## Where to Edit

Edit `announcements.json` at the repository root on branch `main` and push to GitHub.

## Required Schema & Rules

```json
{
  "announcements": [
    {
      "id": "2026-12-01-short-unique-slug",
      "type": "info",
      "title": {
        "en-US": "Short English title",
        "pt-BR": "Título curto em português"
      },
      "message": {
        "en-US": "Clear, concise message body in English.",
        "pt-BR": "Mensagem clara e concisa em português."
      },
      "actionUrl": "https://github.com/profilehub-app/imagex/releases",
      "actionLabel": {
        "en-US": "See details",
        "pt-BR": "Ver detalhes"
      },
      "minVersion": "5.9.0",
      "maxVersion": "6.0.0",
      "expiresAt": "2027-01-01T00:00:00Z"
    }
  ]
}
```

### Mandatory Rules for Any Maintainer or AI Publishing a Message

1. **Always create a new unique `"id"`** for every new announcement (for example `"2026-12-05-maintenance"`). Each user's PC records seen IDs locally so the same `"id"` is never delivered twice.
2. **`"type"`** must be one of `"info"`, `"success"`, or `"warning"` (invalid values fall back to `"info"`).
3. **Provide both `"en-US"` and `"pt-BR"`** inside `"title"` and `"message"` (and `"actionLabel"` when used). Plain strings also work as a fallback.
4. **`"actionUrl"` (optional)** must be a valid public `https://` URL with no credentials; non-HTTPS or unsafe URLs are automatically stripped.
5. **`"minVersion"`, `"maxVersion"`, and `"expiresAt"` (ISO-8601 UTC)** are optional. Version-mismatched announcements are skipped without being marked seen so users receive them after upgrading.
6. **To retire an announcement**, either let `"expiresAt"` pass or remove its object from the array. When no announcements are active, leave `{"announcements": []}`.
7. **Privacy & workspace rules:** Never include personal user data or any external site-identifying tokens in `announcements.json`.
