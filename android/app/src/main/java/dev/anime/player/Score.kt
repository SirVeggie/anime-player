package dev.anime.player

import org.json.JSONObject

/**
 * Asks the PC for the AniList score of an episode's series, or to save [change] first. Zero removes the score.
 * The AniList login never leaves the PC. The answer is what the UI shows, also when it didn't work.
 */
internal fun score(id: String, change: Double?, request: (Request) -> Reply): JSONObject {
    fun failed(message: String?) = JSONObject().put("state", "failed").put("message", message)
    val headers = if (change == null) emptyMap() else mapOf("X-Anime-Action" to "score", "Content-Type" to "application/json")
    val body = if (change == null) ByteArray(0) else JSONObject().put("score", change).toString().toByteArray()
    val answer = try {
        // The PC gives AniList 20 seconds.
        val reply = request(Request("/pc/score/$id", 64 * 1024, post = change != null, headers = headers, body = body, timeout = 30_000))
        when (reply.code) {
            200 -> JSONObject(String(reply.body))
            403, 404 -> failed("Kinokoi on your PC is too old for this. Update it there first.")
            409 -> failed("The file changed on the PC. Refresh the library, then try again.")
            else -> failed("The PC couldn’t answer (code ${reply.code}). Try again.")
        }
    } catch (e: Exception) {
        failed(when {
            // These are written for the user.
            e is Unreachable || e is IllegalStateException -> e.message
            change != null -> "The connection was lost, so the score may not be saved. Save it again to be sure."
            else -> "The connection was lost. Try again."
        })
    }
    return answer.put("type", "score").put("id", id).put("saving", change != null)
}
