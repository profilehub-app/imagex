package com.example.imagex

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.example.imagex.ui.theme.IMAGEXTheme
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val filePickerLauncher = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        filePathCallback?.onReceiveValue(uris.toTypedArray())
        filePathCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        setContent {
            IMAGEXTheme {
                Surface(
                    modifier = Modifier.fillMaxSize(),
                    color = MaterialTheme.colorScheme.background
                ) {
                    AppShell(
                        onOpenFilePicker = { callback ->
                            filePathCallback?.onReceiveValue(null)
                            filePathCallback = callback
                            filePickerLauncher.launch("*/*")
                        }
                    )
                }
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun AppShell(
    onOpenFilePicker: (ValueCallback<Array<Uri>>) -> Unit
) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("imagex_prefs", Context.MODE_PRIVATE) }
    val defaultLocalHost = "http://192.168.50.109:8100"
    val emulatorHost = "http://10.0.2.2:8100"

    var serverUrl by remember { mutableStateOf(prefs.getString("server_url", defaultLocalHost) ?: defaultLocalHost) }
    var isConfiguringServer by remember { mutableStateOf(serverUrl.isBlank()) }
    var urlInput by remember { mutableStateOf(if (serverUrl.isNotBlank()) serverUrl else defaultLocalHost) }

    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var canGoBack by remember { mutableStateOf(false) }
    var isLoading by remember { mutableStateOf(false) }
    var loadingProgress by remember { mutableStateOf(0) }
    var hasConnectionError by remember { mutableStateOf(false) }

    // Automatic timeout: if loading exceeds 8 seconds without response, show error screen
    LaunchedEffect(serverUrl, isLoading) {
        if (isLoading) {
            delay(8000L)
            if (isLoading) {
                webViewRef?.stopLoading()
                isLoading = false
                hasConnectionError = true
            }
        }
    }

    // Back key navigation: if history exists, go back in web; otherwise open server dialog
    BackHandler(enabled = !isConfiguringServer) {
        if (canGoBack && webViewRef?.canGoBack() == true) {
            webViewRef?.goBack()
        } else {
            urlInput = serverUrl
            isConfiguringServer = true
        }
    }

    Box(modifier = Modifier.fillMaxSize().statusBarsPadding()) {
        if (serverUrl.isNotBlank()) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    WebView(ctx).apply {
                        layoutParams = ViewGroup.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        )

                        settings.apply {
                            javaScriptEnabled = true
                            domStorageEnabled = true
                            mediaPlaybackRequiresUserGesture = false
                            loadWithOverviewMode = true
                            useWideViewPort = true
                            setSupportZoom(false)
                            allowFileAccess = true
                            cacheMode = WebSettings.LOAD_DEFAULT
                            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                        }

                        webViewClient = object : WebViewClient() {
                            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                                super.onPageStarted(view, url, favicon)
                                if (url != "about:blank") {
                                    isLoading = true
                                    hasConnectionError = false
                                }
                                canGoBack = view?.canGoBack() == true
                            }

                            override fun onPageFinished(view: WebView?, url: String?) {
                                super.onPageFinished(view, url)
                                if (url != "about:blank") {
                                    isLoading = false
                                }
                                canGoBack = view?.canGoBack() == true
                            }

                            override fun onReceivedError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                error: WebResourceError?
                            ) {
                                super.onReceivedError(view, request, error)
                                if (request?.isForMainFrame == true) {
                                    isLoading = false
                                    hasConnectionError = true
                                }
                            }

                            @Suppress("DEPRECATION")
                            @Deprecated("Deprecated in Java")
                            override fun onReceivedError(
                                view: WebView?,
                                errorCode: Int,
                                description: String?,
                                failingUrl: String?
                            ) {
                                super.onReceivedError(view, errorCode, description, failingUrl)
                                isLoading = false
                                hasConnectionError = true
                            }

                            override fun onReceivedHttpError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                errorResponse: WebResourceResponse?
                            ) {
                                super.onReceivedHttpError(view, request, errorResponse)
                                if (request?.isForMainFrame == true && (errorResponse?.statusCode ?: 200) >= 400) {
                                    isLoading = false
                                    hasConnectionError = true
                                }
                            }

                            override fun onReceivedSslError(
                                view: WebView?,
                                handler: SslErrorHandler?,
                                error: SslError?
                            ) {
                                super.onReceivedSslError(view, handler, error)
                                isLoading = false
                                hasConnectionError = true
                            }
                        }

                        webChromeClient = object : WebChromeClient() {
                            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                                super.onProgressChanged(view, newProgress)
                                loadingProgress = newProgress
                                if (newProgress >= 100) {
                                    isLoading = false
                                }
                            }

                            override fun onShowFileChooser(
                                webView: WebView?,
                                filePathCallback: ValueCallback<Array<Uri>>?,
                                fileChooserParams: FileChooserParams?
                            ): Boolean {
                                filePathCallback?.let { onOpenFilePicker(it) }
                                return true
                            }
                        }

                        loadUrl(serverUrl)
                        webViewRef = this
                    }
                },
                update = { view ->
                    webViewRef = view
                }
            )
        }

        // Top loading progress bar
        if (isLoading) {
            LinearProgressIndicator(
                progress = { loadingProgress / 100f },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(3.dp)
                    .align(Alignment.TopCenter),
                color = MaterialTheme.colorScheme.primary
            )
        }

        // Floating Quick Settings Button (Always accessible in top corner)
        if (!isConfiguringServer) {
            SmallFloatingActionButton(
                onClick = {
                    urlInput = serverUrl
                    isConfiguringServer = true
                },
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 8.dp, end = 8.dp),
                containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.8f),
                contentColor = MaterialTheme.colorScheme.onSurfaceVariant
            ) {
                Text(
                    text = "⚙️",
                    style = MaterialTheme.typography.titleMedium
                )
            }
        }

        // Loading banner with instant "Trocar Servidor" button
        if (isLoading && !hasConnectionError && !isConfiguringServer) {
            Surface(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(16.dp),
                shape = RoundedCornerShape(24.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.95f),
                shadowElevation = 6.dp
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = MaterialTheme.colorScheme.primary
                    )
                    Text(
                        text = stringResource(R.string.connecting_to, serverUrl),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1
                    )
                    FilledTonalButton(
                        onClick = {
                            webViewRef?.stopLoading()
                            isLoading = false
                            urlInput = serverUrl
                            isConfiguringServer = true
                        },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                        modifier = Modifier.height(32.dp)
                    ) {
                        Text(
                            text = stringResource(R.string.btn_change_server),
                            style = MaterialTheme.typography.labelSmall
                        )
                    }
                }
            }
        }

        // Connection Error Screen
        if (hasConnectionError && !isConfiguringServer) {
            Surface(
                modifier = Modifier.fillMaxSize(),
                color = MaterialTheme.colorScheme.background
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center
                ) {
                    Text(
                        text = stringResource(R.string.connection_error_title),
                        style = MaterialTheme.typography.headlineSmall,
                        color = MaterialTheme.colorScheme.error,
                        textAlign = TextAlign.Center
                    )
                    Spacer(modifier = Modifier.height(12.dp))
                    Text(
                        text = stringResource(R.string.connection_error_message, serverUrl),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onBackground,
                        textAlign = TextAlign.Center
                    )
                    Spacer(modifier = Modifier.height(20.dp))

                    // Quick-switch suggestion buttons
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        OutlinedButton(
                            onClick = {
                                val target = defaultLocalHost
                                prefs.edit().putString("server_url", target).apply()
                                serverUrl = target
                                hasConnectionError = false
                                isLoading = true
                                webViewRef?.loadUrl(target)
                            }
                        ) {
                            Text(stringResource(R.string.try_wifi))
                        }
                        OutlinedButton(
                            onClick = {
                                val target = emulatorHost
                                prefs.edit().putString("server_url", target).apply()
                                serverUrl = target
                                hasConnectionError = false
                                isLoading = true
                                webViewRef?.loadUrl(target)
                            }
                        ) {
                            Text(stringResource(R.string.try_emulator))
                        }
                    }

                    Spacer(modifier = Modifier.height(16.dp))
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        OutlinedButton(
                            onClick = {
                                urlInput = serverUrl
                                isConfiguringServer = true
                            }
                        ) {
                            Text(stringResource(R.string.btn_change_server))
                        }
                        Button(
                            onClick = {
                                hasConnectionError = false
                                isLoading = true
                                webViewRef?.loadUrl(serverUrl)
                            }
                        ) {
                            Text(stringResource(R.string.btn_retry))
                        }
                    }
                }
            }
        }

        // Server URL Configuration Dialog
        if (isConfiguringServer) {
            AlertDialog(
                onDismissRequest = {
                    if (serverUrl.isNotBlank()) {
                        isConfiguringServer = false
                    }
                },
                title = {
                    Text(text = stringResource(R.string.server_url_dialog_title))
                },
                text = {
                    Column {
                        Text(
                            text = stringResource(R.string.server_url_dialog_message),
                            style = MaterialTheme.typography.bodyMedium
                        )
                        Spacer(modifier = Modifier.height(12.dp))

                        // Suggestion chips
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            SuggestionChip(
                                onClick = { urlInput = defaultLocalHost },
                                label = { Text(stringResource(R.string.quick_wifi)) }
                            )
                            SuggestionChip(
                                onClick = { urlInput = emulatorHost },
                                label = { Text(stringResource(R.string.quick_emulator)) }
                            )
                        }

                        Spacer(modifier = Modifier.height(12.dp))
                        OutlinedTextField(
                            value = urlInput,
                            onValueChange = { urlInput = it },
                            placeholder = { Text(stringResource(R.string.server_url_hint)) },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                },
                confirmButton = {
                    Button(
                        onClick = {
                            val formatted = ServerUrlValidator.normalize(urlInput)
                            if (formatted.isNotBlank()) {
                                prefs.edit().putString("server_url", formatted).apply()
                                serverUrl = formatted
                                isConfiguringServer = false
                                hasConnectionError = false
                                isLoading = true
                                webViewRef?.loadUrl(formatted)
                            }
                        }
                    ) {
                        Text(stringResource(R.string.btn_connect))
                    }
                },
                dismissButton = {
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        TextButton(
                            onClick = { urlInput = defaultLocalHost }
                        ) {
                            Text(stringResource(R.string.btn_reset))
                        }
                        if (serverUrl.isNotBlank()) {
                            TextButton(onClick = { isConfiguringServer = false }) {
                                Text(stringResource(R.string.btn_cancel))
                            }
                        }
                    }
                }
            )
        }
    }
}
