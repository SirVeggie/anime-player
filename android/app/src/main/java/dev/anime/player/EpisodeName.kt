package dev.anime.player

/**
 * Filename parsing for anime releases. Pure Kotlin so it runs in JVM unit tests.
 */
data class EpisodeName(
    val series: String,
    val season: Int?,
    val episode: Double?,
    val title: String,
) {
    companion object {
        val VIDEO = setOf("mkv", "mp4", "m4v", "avi", "webm", "mov", "wmv", "flv", "ts", "m2ts", "ogm", "mpg", "mpeg")
        val SUBTITLE = setOf("ass", "ssa", "srt", "vtt", "sub", "sup", "idx")

        fun extension(name: String): String = name.substringAfterLast('.', "").lowercase()
        fun stem(name: String): String = if (name.contains('.')) name.substringBeforeLast('.') else name
        fun isVideo(name: String) = extension(name) in VIDEO
        fun isSubtitle(name: String) = extension(name) in SUBTITLE

        /** True when a subtitle file belongs to a video: same stem, optionally followed by a language/tag. */
        fun isSidecar(video: String, subtitle: String): Boolean {
            if (!isSubtitle(subtitle)) return false
            val v = stem(video).lowercase()
            val s = stem(subtitle).lowercase()
            return s == v || (s.startsWith(v) && s[v.length] in ".-_ [(")
        }

        // Android's ICU rejects a literal closing brace that the desktop JVM accepts.
        private val brackets = Regex("""\[[^\]]*\]|\{[^}]*\}|【[^】]*】""")
        private val parens = Regex("""\(([^)]*)\)""")
        private val year = Regex("""^(19|20)\d\d$""")
        private val junk = Regex(
            """(?i)\b(\d{3,4}p|\d{3,4}x\d{3,4}|[xh]\.?26[45]|hevc|avc|aac\d?(\.\d)?|flac|opus|ac3|e-?ac-?3|dts|ddp?\d?(\.\d)?|""" +
                """bd(rip)?|blu-?ray|web(-?dl|-?rip)?|dvd(rip)?|hdtv|10-?bits?|8-?bits?|hi10p?|dual[ -]?audio|multi-?subs?|""" +
                """remux|uncensored|batch|cr|nf|amzn|dsnp)\b.*$"""
        )
        private val sxe = Regex("""(?i)\bS(\d{1,2})\s*E(\d{1,4}(?:\.\d)?)(?:v\d+)?\b""")
        private val epWord = Regex("""(?i)\b(?:episode|ep|e)\.?\s*(\d{1,4}(?:\.\d)?)(?:v\d+)?\b""")
        private val dashNum = Regex("""\s[-–]\s*#?(\d{1,4}(?:\.\d)?)(?:v\d+)?(?=\s|$)""")
        private val trailingNum = Regex("""(?:^|\s)#?(\d{1,4}(?:\.\d)?)(?:v\d+)?$""")
        private val seasonWord = Regex("""(?i)\b(?:season\s*(\d{1,2})|s(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+season)\b""")

        fun parse(fileName: String, folderName: String? = null): EpisodeName {
            var s = stem(fileName)
            s = brackets.replace(s, " ")
            s = parens.replace(s) { m -> if (year.matches(m.groupValues[1].trim())) "(${m.groupValues[1].trim()})" else " " }
            if (!s.contains(' ') || s.count { it == '.' || it == '_' } >= 2) s = s.replace('_', ' ').replace(Regex("""\.(?!\d(?:\D|$))"""), " ")
            s = s.replace('_', ' ')
            s = squash(s)
            // Strip release tags only when something precedes them.
            junk.find(s)?.let { if (it.range.first > 0) s = s.substring(0, it.range.first) }
            s = squash(s)

            var season: Int? = null
            var episode: Double? = null
            var series = s
            var rest = ""

            val m = sxe.find(s)
            if (m != null) {
                season = m.groupValues[1].toInt()
                episode = m.groupValues[2].toDouble()
                // Each season is its own series on the PC, named the way the file writes it.
                series = clean(s.substring(0, m.range.first)).let { if (it.isEmpty()) "" else "$it S${m.groupValues[1]}" }
                rest = s.substring(m.range.last + 1)
            } else {
                val hit = dashNum.find(s) ?: epWord.find(s) ?: trailingNum.find(s)?.takeIf { !year.matches(it.groupValues[1]) }
                if (hit != null) {
                    episode = hit.groupValues[1].toDouble()
                    series = s.substring(0, hit.range.first); rest = s.substring(hit.range.last + 1)
                }
            }

            if (season == null) season = seasonWord.find(series)?.groupValues?.drop(1)?.firstOrNull { it.isNotEmpty() }?.toInt()
            series = clean(series)
            rest = clean(rest)
            if (series.isEmpty() && folderName != null) series = clean(parse("$folderName.dir").series.ifEmpty { folderName })
            if (series.isEmpty()) series = clean(s).ifEmpty { stem(fileName) }

            val title = when {
                episode == null -> clean(s).ifEmpty { stem(fileName) }
                else -> {
                    val n = episode!!.let { if (it % 1.0 == 0.0) it.toLong().toString() else it.toString() }
                    if (rest.isNotEmpty()) "Episode $n - $rest" else "Episode $n"
                }
            }
            return EpisodeName(series, season, episode, title)
        }

        private fun squash(s: String) = s.replace(Regex("""\s+"""), " ").trim()
        private fun clean(s: String) = squash(s).trim(' ', '-', '–', '.', '_', '~', ',', ':', '#').let(::squash)
    }
}
