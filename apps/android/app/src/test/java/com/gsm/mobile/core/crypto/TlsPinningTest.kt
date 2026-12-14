package com.gsm.mobile.core.crypto

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.ByteArrayInputStream
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate

class TlsPinningTest {
    private val nodeGeneratedPem =
        "-----BEGIN CERTIFICATE-----\n" +
            "MIIBlDCCATygAwIBAgIQIvIh1LEFjsHvt3nfE/Nq8TAKBggqhkjOPQQDAjAYMRYw\n" +
            "FAYDVQQDDA1HU00tVGVzdC1Ob2RlMB4XDTI2MTIxNDA2MTcyM1oXDTM2MTIxMTA2\n" +
            "MjIyM1owGDEWMBQGA1UEAwwNR1NNLVRlc3QtTm9kZTBZMBMGByqGSM49AgEGCCqG\n" +
            "SM49AwEHA0IABKJBCI+r0RDlRS5zTbI3FE5BjnsjbWa8TzVlVhnuanAoDtEmjC3E\n" +
            "doDF/eVi5VJDXdM+HMaoNErrLxgsK6YZJeWjaDBmMAwGA1UdEwEB/wQCMAAwDgYD\n" +
            "VR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMDEGA1UdEQQqMCiCCWxv\n" +
            "Y2FsaG9zdIIPREVTS1RPUC1BRjY1TE1ShwR/AAABhwTAqADHMAoGCCqGSM49BAMC\n" +
            "A0YAMEMCHwmw/XmptUNJzPnzCkxTI6m0YEeiRIF7H3oh5v621FkCIFFIQ4rdMvIR\n" +
            "YaJv17x8rU8IsqXAkPniaDUNofTVJLSj\n" +
            "-----END CERTIFICATE-----\n"

    private val expectedFingerprint =
        "D3:EB:12:47:D4:40:AE:FC:E7:F7:91:03:DA:B8:3F:F8:18:CC:2D:F2:E4:DB:8C:03:7F:E9:EC:97:96:30:04:23"

    private fun parseCert(): X509Certificate {
        val cf = CertificateFactory.getInstance("X.509")
        return ByteArrayInputStream(nodeGeneratedPem.toByteArray(Charsets.UTF_8)).use {
            cf.generateCertificate(it) as X509Certificate
        }
    }

    @Test
    fun `parses Node self-signed X509 cert and matches SHA-256 fingerprint`() {
        val cert = parseCert()
        val fp = TlsPinning.sha256Fingerprint(cert)
        assertEquals(expectedFingerprint, fp)

        val tm = TlsPinning.createPinnedTrustManager(expectedFingerprint)
        tm.checkServerTrusted(arrayOf(cert), "EC")
    }

    @Test(expected = TlsPinMismatchException::class)
    fun `rejects mismatched certificate fingerprint`() {
        val cert = parseCert()
        val wrongFp =
            "00:EB:12:47:D4:40:AE:FC:E7:F7:91:03:DA:B8:3F:F8:18:CC:2D:F2:E4:DB:8C:03:7F:E9:EC:97:96:30:04:23"
        val tm = TlsPinning.createPinnedTrustManager(wrongFp)
        tm.checkServerTrusted(arrayOf(cert), "EC")
    }
}
