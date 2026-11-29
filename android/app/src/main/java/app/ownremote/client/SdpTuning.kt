package app.ownremote.client

internal fun shouldDisableH265ForDevice(brand: String, model: String): Boolean {
    val combined = "${brand.trim()} ${model.trim()}"
    return combined.contains("GTX", ignoreCase = true) && Regex("\\bGTX\\s*[6-9]\\d{2}\\b", RegexOption.IGNORE_CASE).containsMatchIn(combined)
}

internal fun androidDecoderMaxDimension(brand: String, model: String): Int? {
    val normalizedBrand = brand.trim().lowercase()
    val normalizedModel = model.trim().uppercase()
    // Aligned with UU 4.49.0 streamer-config.json MediaCodec decode capability cap.
    if (normalizedBrand == "lenovo" && normalizedModel == "TB371FC") return 2560
    return null
}

internal fun tuneVideoSdp(
    sdp: String,
    omitStartBitrate: Boolean = false,
    chroma444: Boolean = false,
    hdr: Boolean = false,
    disableH265: Boolean = false,
): String {
    if (!sdp.contains("m=video ")) return sdp
    val newline = if (sdp.contains("\r\n")) "\r\n" else "\n"
    val lines = sdp.split(newline)
    val videoStart = lines.indexOfFirst { it.startsWith("m=video ") }
    if (videoStart < 0) return sdp
    val videoEnd = (videoStart + 1 until lines.size).firstOrNull { lines[it].startsWith("m=") } ?: lines.size
    var section = lines.subList(videoStart, videoEnd).toMutableList()
    val header = section[0].split(" ")
    if (header.size <= 4) return sdp
    var payloads = header.drop(3)

    val codecByPt = HashMap<String, String>()
    val fmtpByPt = HashMap<String, String>()
    val rtxForApt = HashMap<String, String>()
    val rtpmapRegex = Regex("^a=rtpmap:(\\d+)\\s+([A-Za-z0-9_-]+)/", RegexOption.IGNORE_CASE)
    val fmtpRegex = Regex("^a=fmtp:(\\d+)\\s+(.*)$", RegexOption.IGNORE_CASE)
    val aptRegex = Regex("(?:^|;\\s*)apt=(\\d+)", RegexOption.IGNORE_CASE)
    val ptAttrRegex = Regex("^a=(?:rtpmap|fmtp|rtcp-fb):(\\d+)\\b", RegexOption.IGNORE_CASE)

    for (line in section) {
        rtpmapRegex.find(line)?.let { m -> codecByPt[m.groupValues[1]] = m.groupValues[2].lowercase() }
        fmtpRegex.find(line)?.let { m ->
            val pt = m.groupValues[1]
            val params = m.groupValues[2]
            fmtpByPt[pt] = params
            aptRegex.find(params)?.let { apt -> rtxForApt[apt.groupValues[1]] = pt }
        }
    }

    if (disableH265) {
        val blocked = HashSet<String>()
        for (pt in payloads) {
            val codec = codecByPt[pt]
            if (codec == "h265" || codec == "hevc") {
                blocked.add(pt)
                rtxForApt[pt]?.let(blocked::add)
            }
        }
        val remaining = payloads.filterNot { it in blocked }
        val fallbackCodecs = setOf("h264", "vp9", "av1", "vp8")
        if (blocked.isNotEmpty() && remaining.any { codecByPt[it] in fallbackCodecs }) {
            payloads = remaining
            val next = ArrayList<String>(section.size)
            next.add((header.take(3) + payloads).joinToString(" "))
            for (line in section.drop(1)) {
                val pt = ptAttrRegex.find(line)?.groupValues?.get(1)
                if (pt == null || pt !in blocked) next.add(line)
            }
            section = next
        }
    }

    val videoCodecs = setOf("h264", "h265", "hevc", "vp9", "av1", "vp8")
    val advancedColor = chroma444 || hdr
    val rankPts = if (advancedColor) payloads.filter { codecByPt[it] in videoCodecs }
        else payloads.filter { codecByPt[it] == "h264" }
    if (rankPts.isNotEmpty()) {
        fun score(pt: String): Int {
            val codec = codecByPt[pt].orEmpty()
            val fmtp = fmtpByPt[pt]?.lowercase().orEmpty()
            if (hdr) {
                if (codec == "av1" && ("profile=1" in fmtp || "profile=2" in fmtp || "profile=" !in fmtp)) return 0
                if (codec == "vp9" && ("profile-id=2" in fmtp || "profile-id=3" in fmtp)) return 1
                if ((codec == "h265" || codec == "hevc") && "profile-id=2" in fmtp) return 2
            }
            if (chroma444) {
                if (codec == "vp9" && ("profile-id=1" in fmtp || "profile-id=3" in fmtp)) return 0
                if (codec == "av1" && ("profile=1" in fmtp || "profile=2" in fmtp)) return 1
                if (codec == "h264" && "profile-level-id=f400" in fmtp) return 2
            }
            return when (codec) {
                "h264" -> when {
                    "packetization-mode=1" in fmtp && "profile-level-id=42e0" in fmtp -> 10
                    "packetization-mode=1" in fmtp && "profile-level-id=4200" in fmtp -> 11
                    "packetization-mode=1" in fmtp && "profile-level-id=4d00" in fmtp -> 12
                    "packetization-mode=1" in fmtp && "profile-level-id=6400" in fmtp -> 13
                    "packetization-mode=1" in fmtp -> 14
                    else -> 15
                }
                "av1" -> 20
                "vp9" -> 30
                "h265", "hevc" -> 35
                "vp8" -> 40
                else -> 50
            }
        }
        val preferred = ArrayList<String>(payloads.size)
        val seen = HashSet<String>()
        for (pt in rankPts.sortedBy(::score)) {
            if (seen.add(pt)) preferred.add(pt)
            val rtx = rtxForApt[pt]
            if (rtx != null && rtx in payloads && seen.add(rtx)) preferred.add(rtx)
        }
        for (pt in payloads) {
            if (seen.add(pt)) preferred.add(pt)
        }
        section[0] = (header.take(3) + preferred).joinToString(" ")
    }

    val primaryPts = payloads.filter { codecByPt[it] in videoCodecs }.toSet()
    fun bitrateParams(current: String): String {
        val params = if (current.isEmpty()) mutableListOf() else current.split(';').toMutableList()
        if (omitStartBitrate) {
            params.removeAll { it.trimStart().startsWith("x-google-start-bitrate=", ignoreCase = true) }
        } else if (params.none { it.trimStart().startsWith("x-google-start-bitrate=", ignoreCase = true) }) {
            params.add("x-google-start-bitrate=4000")
        }
        if (params.none { it.trimStart().startsWith("x-google-min-bitrate=", ignoreCase = true) }) {
            params.add("x-google-min-bitrate=500")
        }
        return params.joinToString(";")
    }
    val tuned = ArrayList<String>(section.size + 4)
    for (line in section) {
        val fm = fmtpRegex.find(line)
        if (fm != null && fm.groupValues[1] in primaryPts) {
            val pt = fm.groupValues[1]
            tuned.add("a=fmtp:$pt ${bitrateParams(fm.groupValues[2])}")
        } else {
            tuned.add(line)
            val rm = rtpmapRegex.find(line)
            if (rm != null && rm.groupValues[1] in primaryPts && rm.groupValues[1] !in fmtpByPt) {
                tuned.add("a=fmtp:${rm.groupValues[1]} ${bitrateParams("")}")
            }
        }
    }

    return buildList(lines.size + 4) {
        addAll(lines.subList(0, videoStart))
        addAll(tuned)
        addAll(lines.subList(videoEnd, lines.size))
    }.joinToString(newline)
}
