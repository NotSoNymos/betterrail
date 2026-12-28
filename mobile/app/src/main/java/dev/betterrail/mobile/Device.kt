package dev.betterrail.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Date

internal class Device(context: Context) {
    private val prefs = context.getSharedPreferences("paired", Context.MODE_PRIVATE)
    private val alias = "betterrail-device-v1"

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    @Synchronized
    fun identity(create: Boolean): Identity {
        val ks = store()
        if (!ks.containsAlias(alias)) {
            check(create)
            val spec =
                KeyGenParameterSpec.Builder(
                        alias,
                        KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
                    )
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(
                        KeyProperties.DIGEST_SHA256,
                        KeyProperties.DIGEST_SHA384,
                        KeyProperties.DIGEST_SHA512,
                    )
                    .setCertificateNotBefore(Date(System.currentTimeMillis() - 86400000L))
                    .setCertificateNotAfter(Date(System.currentTimeMillis() + 315360000000L))
                    .build()
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                initialize(spec)
                generateKeyPair()
            }
        }
        return Identity(
            ks.getKey(alias, null) as PrivateKey,
            ks.getCertificate(alias) as X509Certificate,
        )
    }

    fun profile(): Profile? =
        prefs.getString("relay", null)?.let {
            Profile(it, prefs.getString("pin", null)!!, prefs.getString("route", null)!!)
        }

    fun save(p: Profile) {
        check(
            prefs
                .edit()
                .putString("relay", p.relay)
                .putString("pin", p.pin)
                .putString("route", p.route)
                .commit()
        )
    }

    @Synchronized
    fun clear() {
        store().deleteEntry(alias)
        check(prefs.edit().clear().commit())
    }
}
