// Drive access on Android through Google Play services' AuthorizationClient.
// https://developer.android.com/identity/authorization
//
// mael needs access to Drive, not an identity: the account comes from Drive's about.get. So there
// is no Credential Manager here, only authorization. `authorize` runs on a user tap from the
// activity and lets the user pick any account on the phone; `token` renews silently for the
// account named, with the application context, so it can never show a window: a consent it would
// need becomes the 'consent' error instead.
//
// Play services keep the grant and cache the access token; this module stores nothing.
// `authorize` and `token` both resolve the map `grant` builds; nativeSignIn.ts reads it in one place.
// Errors carry a fixed code and message, never Google's text.
package expo.modules.maelgoogleauth

import android.accounts.Account
import android.app.Activity
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.ClearTokenRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.CommonStatusCodes
import com.google.android.gms.common.api.Scope
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val REQUEST_CODE = 41_871

class MaelGoogleAuthModule : Module() {
  /** The sign-in waiting for the consent window. Read and written on the main thread only. */
  private var pending: Promise? = null

  override fun definition() = ModuleDefinition {
    Name("MaelGoogleAuth")

    // On the main thread, like Play services' listeners and OnActivityResult, so `pending` has one owner.
    AsyncFunction("authorize") { scope: String, promise: Promise ->
      val activity = appContext.currentActivity ?: return@AsyncFunction fail(promise, "failed")
      // A window that never answered, for example after its activity was destroyed, must not block a new tap.
      pending?.let { fail(it, "cancelled") }
      pending = promise
      // No account is set, so the user chooses one, also another than last time.
      val request = AuthorizationRequest.builder()
        .setRequestedScopes(listOf(Scope(scope)))
        .setPrompt(AuthorizationRequest.Prompt.SELECT_ACCOUNT)
        .build()
      run(promise) {
        Identity.getAuthorizationClient(activity).authorize(request)
          .addOnSuccessListener { result ->
            // Replaced by a newer tap, which already settled this promise.
            if (pending !== promise) return@addOnSuccessListener
            val intent = result.pendingIntent
            if (!result.hasResolution() || intent == null) return@addOnSuccessListener grant(promise, result)
            try {
              @Suppress("DEPRECATION")
              activity.startIntentSenderForResult(intent.intentSender, REQUEST_CODE, null, 0, 0, 0)
            } catch (e: Exception) {
              fail(promise, "failed")
            }
          }
          .addOnFailureListener { if (pending === promise) fail(promise, codeOf(it)) }
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("token") { scope: String, account: String, promise: Promise ->
      val context = appContext.reactContext?.applicationContext ?: return@AsyncFunction fail(promise, "failed")
      // Only this account may answer, never another one on the phone.
      val request = AuthorizationRequest.builder()
        .setRequestedScopes(listOf(Scope(scope)))
        .setAccount(Account(account, "com.google"))
        .build()
      run(promise) {
        Identity.getAuthorizationClient(context).authorize(request)
          .addOnSuccessListener { result ->
            if (result.hasResolution()) fail(promise, "consent") else grant(promise, result)
          }
          .addOnFailureListener { fail(promise, codeOf(it)) }
      }
    }

    /** Drops a token Drive refused from Play services' cache, so the next `token` gets a new one. */
    AsyncFunction("clearToken") { token: String, promise: Promise ->
      val context = appContext.reactContext?.applicationContext ?: return@AsyncFunction promise.resolve(null)
      run(promise) {
        Identity.getAuthorizationClient(context)
          .clearToken(ClearTokenRequest.builder().setToken(token).build())
          .addOnCompleteListener { promise.resolve(null) }
      }
    }

    OnActivityResult { activity, payload ->
      if (payload.requestCode != REQUEST_CODE) return@OnActivityResult
      val promise = pending ?: return@OnActivityResult
      try {
        val data = payload.data ?: throw IllegalArgumentException("no result")
        grant(promise, Identity.getAuthorizationClient(activity).getAuthorizationResultFromIntent(data))
      } catch (e: Exception) {
        fail(promise, if (payload.resultCode == Activity.RESULT_CANCELED) "cancelled" else codeOf(e))
      }
    }
  }

  private fun grant(promise: Promise, result: AuthorizationResult) {
    if (pending === promise) pending = null
    val token = result.accessToken
    if (token.isNullOrEmpty()) return fail(promise, "failed")
    @Suppress("DEPRECATION")
    val account = result.toGoogleSignInAccount()?.account?.name
    promise.resolve(mapOf("token" to token, "scopes" to result.grantedScopes, "account" to account))
  }

  /** Play services missing or disabled may throw before a task exists. */
  private inline fun run(promise: Promise, start: () -> Unit) {
    try {
      start()
    } catch (e: Exception) {
      fail(promise, codeOf(e))
    }
  }

  private fun fail(promise: Promise, code: String) {
    if (pending === promise) pending = null
    promise.reject(code, "Google authorization failed ($code)", null)
  }

  private fun codeOf(error: Exception): String =
    when ((error as? ApiException)?.statusCode) {
      CommonStatusCodes.CANCELED -> "cancelled"
      CommonStatusCodes.NETWORK_ERROR, CommonStatusCodes.TIMEOUT -> "offline"
      CommonStatusCodes.SIGN_IN_REQUIRED, CommonStatusCodes.RESOLUTION_REQUIRED -> "consent"
      // SERVICE_MISSING, SERVICE_VERSION_UPDATE_REQUIRED, SERVICE_DISABLED, SERVICE_INVALID; also 18, updating.
      1, 2, 3, 9, 18 -> "unavailable"
      null -> if (error is SecurityException || error is IllegalStateException) "unavailable" else "failed"
      else -> "failed"
    }
}
