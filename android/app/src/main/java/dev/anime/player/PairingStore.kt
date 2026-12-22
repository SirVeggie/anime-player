package dev.anime.player

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The paired PC. Without a [token] the device has to pair again: the PC [removed] it, or the key is gone. */
internal data class Pairing(val peer: Peer, val token: String?, val manage: Boolean = false, val removed: Boolean = false) {
    // Keeps the token out of anything that prints this.
    override fun toString() = "Pairing(${if (token == null) "inactive" else "active"})"
}

/** Encrypts the token. Bound to the certificate, so a token can't be moved to another PC. */
internal open class TokenVault(private val key: () -> SecretKey = ::keystoreKey) {
    fun seal(token: String, cert: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(cert.toByteArray())
        return Base64.getEncoder().encodeToString(cipher.iv + cipher.doFinal(token.toByteArray()))
    }

    fun open(sealed: String, cert: String): String {
        val bytes = Base64.getDecoder().decode(sealed)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        cipher.updateAAD(cert.toByteArray())
        return String(cipher.doFinal(bytes, 12, bytes.size - 12))
    }

    private companion object {
        const val ALIAS = "pc-link"
        // The key never leaves the Android Keystore.
        fun keystoreKey(): SecretKey {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
            return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
            }.generateKey()
        }
    }
}

/** One small private file. The caller passes the no-backup folder. */
internal class PairingStore(private val dir: File, private val vault: TokenVault = TokenVault()) {
    private val file = File(dir, "pc-link.json")

    fun load(): Pairing? = runCatching {
        if (!file.isFile) return null
        val json = JSONObject(file.readText())
        val list = json.getJSONArray("addresses")
        val relay = json.optJSONObject("relay")?.let { Relay.parse(it.getString("url"), it.getString("host")) }
        val peer = Peer(json.getString("name"), json.getString("cert"), (0 until list.length()).map { list.getString(it) }, relay)
        val sealed = json.optString("token")
        Pairing(peer, if (sealed.isEmpty()) null else runCatching { vault.open(sealed, peer.cert) }.getOrNull(),
            json.optBoolean("manage"), removed = sealed.isEmpty())
    }.getOrNull()

    fun save(pairing: Pairing) {
        val peer = pairing.peer
        val json = JSONObject().put("name", peer.name).put("cert", peer.cert).put("addresses", JSONArray(peer.addresses))
            .put("manage", pairing.manage)
        peer.relay?.let { json.put("relay", JSONObject().put("url", it.url).put("host", it.id)) }
        pairing.token?.let { json.put("token", vault.seal(it, peer.cert)) }
        dir.mkdirs()
        val tmp = File(dir, "pc-link.tmp")
        tmp.writeText(json.toString())
        check(tmp.renameTo(file)) { "Couldn’t save the pairing." }
    }

    fun clear() {
        check(!file.exists() || file.delete()) { "Couldn’t remove the pairing." }
    }
}
