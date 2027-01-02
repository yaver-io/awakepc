package io.yaver.tv.ui

import android.os.Bundle
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import io.yaver.tv.TvApp

/**
 * MainActivity — the single Compose-hosting activity of the TV app. The whole
 * app is one activity + one navigation host; the auth gate lives in the host,
 * exactly like tvOS RootView (YaverTVApp.swift): signed-in → Dashboard, else
 * SignIn. D-pad/back handling is Compose's default focus navigation.
 */
class MainActivity : ComponentActivity() {

    private val app: TvApp get() = application as TvApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Not after a rotation or when the system restores the app.
        val opening = mutableStateOf(savedInstanceState == null)
        // The launch picture belongs to the starting window only.
        window.setBackgroundDrawableResource(android.R.color.black)
        TvColors.applyTheme(app.store.appearanceTheme.value)
        // Box product (25.12.2026): sign in, then the PCs. The old SSH entry
        // is out of the TV app.
        setContent {
            Surface(modifier = Modifier.fillMaxSize()) {
                YaverTvApp(store = app.store)
                if (opening.value) AwakeOpening { opening.value = false }
            }
        }
    }

    override fun onDestroy() {
        app.speech.shutdown()
        super.onDestroy()
    }

    /** Let the system back/menu key pop the navigation back-stack. */
    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        return super.onKeyDown(keyCode, event)
    }
}
