package dev.teleflock.android

import android.content.ContentResolver
import android.net.Uri
import java.io.File
import java.util.concurrent.Executors

/**
 * Save for files the page holds (a presented document's bytes, a diagram drawn as SVG): Android's
 * WebView has no downloads. The page stages the file in pieces ([stage]: `<cache>/saving/<name>`,
 * the newest file only), the system's "save as" (`ACTION_CREATE_DOCUMENT`) lets the user pick
 * where it goes (Downloads, any folder, a cloud drive), and [write] copies it there off the main
 * thread. No storage permission is involved: the document picker grants the one document.
 */
internal object Saving {
    private val writer = Executors.newSingleThreadExecutor()

    /** `name` as a file name: its last path component, without characters file systems refuse. */
    fun safeName(name: String): String =
        name.substringAfterLast('/').substringAfterLast('\\').replace(Regex("[:*?\"<>|\\x00-\\x1f]"), "_").trim().trimStart('.').ifBlank { "file" }

    /** Where file `name` is staged. */
    fun staged(cache: File, name: String): File = File(File(cache, "saving"), safeName(name))

    /** Appends `bytes` to staged file `name`; `first` starts it over (and drops any other staged file). Its size now. */
    fun stage(cache: File, name: String, bytes: ByteArray, first: Boolean): Long {
        val file = staged(cache, name)
        val dir = file.parentFile ?: throw IllegalStateException("no cache dir")
        if (first) {
            dir.mkdirs()
            dir.listFiles()?.forEach { it.delete() }
        } else if (!file.isFile) {
            throw IllegalStateException("${file.name} was not staged")
        }
        file.appendBytes(bytes)
        return file.length()
    }

    /** Copies staged `from` to document `to` (truncating it), deletes `from`, then [done] (`null`: saved). */
    fun write(resolver: ContentResolver, from: File, to: Uri, done: (Throwable?) -> Unit) {
        writer.execute {
            val failure = runCatching {
                val out = resolver.openOutputStream(to, "wt") ?: throw IllegalStateException("the picked document can't be written")
                out.use { o -> from.inputStream().use { it.copyTo(o) } }
            }.exceptionOrNull()
            from.delete()
            done(failure)
        }
    }
}
