package dev.anime.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EpisodeNameTest {
    @Test fun mixedReleaseTags() {
        val file = "[SubsPlease] Sousou no Frieren - 01 {1080p} 【AAC】 [F02B9CEE].MKV"
        assertTrue(EpisodeName.isVideo(file))
        val parsed = EpisodeName.parse(file)
        assertEquals("Sousou no Frieren", parsed.series)
        assertEquals("Episode 1", parsed.title)
    }

    @Test fun fansubDash() {
        val p = EpisodeName.parse("[SubsPlease] Frieren - 05 (1080p) [ABCD1234].mkv")
        assertEquals("Frieren", p.series)
        assertEquals(5.0, p.episode!!, 0.0)
        assertEquals("Episode 5", p.title)
    }

    @Test fun seasonEpisodeDots() {
        val p = EpisodeName.parse("Spy.x.Family.S02E03.1080p.WEB-DL.x264.mkv")
        assertEquals("Spy x Family S02", p.series)
        assertEquals(2, p.season)
        assertEquals(3.0, p.episode!!, 0.0)
        assertEquals("Episode 3", p.title)
    }

    @Test fun seasonWordAndVersion() {
        val p = EpisodeName.parse("[Group] Mushoku Tensei Season 2 - 12v2 [1080p].mkv")
        assertEquals("Mushoku Tensei Season 2", p.series)
        assertEquals(2, p.season)
        assertEquals(12.0, p.episode!!, 0.0)
    }

    @Test fun seasonsAreSeparateSeriesLikeOnThePc() {
        val p = EpisodeName.parse("[SubsPlease] Sousou no Frieren S2 - 01 (1080p) [4277EF46].mkv")
        assertEquals("Sousou no Frieren S2", p.series)
        assertEquals("Episode 1", p.title)
        assertEquals("Mushoku Tensei S2 Part 2", EpisodeName.parse("[SubsPlease] Mushoku Tensei S2 Part 2 - 1 (1080p) [28A5B6A4].mkv").series)
        assertEquals("Show S2", EpisodeName.parse("S2E03.mkv", "Show S2").series)
    }

    @Test fun episodeWordWithTitle() {
        val p = EpisodeName.parse("Cowboy Bebop Episode 1 - Asteroid Blues.mp4")
        assertEquals("Cowboy Bebop", p.series)
        assertEquals(1.0, p.episode!!, 0.0)
    }

    @Test fun dashWithEpisodeTitle() {
        val p = EpisodeName.parse("Cowboy Bebop - 01 - Asteroid Blues.mkv")
        assertEquals("Cowboy Bebop", p.series)
        assertEquals("Episode 1 - Asteroid Blues", p.title)
    }

    @Test fun underscoresAndHalfEpisode() {
        val p = EpisodeName.parse("Some_Show_-_12.5_[BD].mkv")
        assertEquals("Some Show", p.series)
        assertEquals(12.5, p.episode!!, 0.0)
    }

    @Test fun yearIsNotEpisode() {
        val p = EpisodeName.parse("Your Name (2016) [BD 1080p].mkv")
        assertNull(p.episode)
        assertEquals("Your Name (2016)", p.series)
    }

    @Test fun bareNumberFallsBackToFolder() {
        val p = EpisodeName.parse("03.mkv", "[Group] Made in Abyss [BD 1080p]")
        assertEquals("Made in Abyss", p.series)
        assertEquals(3.0, p.episode!!, 0.0)
    }

    @Test fun sidecars() {
        assertTrue(EpisodeName.isSidecar("Show - 01.mkv", "Show - 01.ass"))
        assertTrue(EpisodeName.isSidecar("Show - 01.mkv", "Show - 01.en.srt"))
        assertFalse(EpisodeName.isSidecar("Show - 01.mkv", "Show - 011.ass"))
        assertFalse(EpisodeName.isSidecar("Show - 01.mkv", "Show - 01.txt"))
        assertTrue(EpisodeName.isVideo("a.MKV"))
    }
}
