package com.gsm.mobile.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.gsm.mobile.core.crypto.AndroidKeystoreVault
import com.gsm.mobile.core.crypto.SecretVault
import com.gsm.mobile.core.network.GsmJson
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString

private val Context.gsmDataStore: DataStore<Preferences> by preferencesDataStore(name = "gsm_nodes_prefs")

data class SavedNode(
    val id: String,
    val name: String,
    val lanUrl: String,
    val wanUrl: String,
    val pairingKey: String,
    val nodeFingerprint: String? = null,
    val tlsFingerprint: String? = null,
    val addedAt: Long = System.currentTimeMillis(),
)

@Serializable
private data class StoredNodeRecord(
    val id: String,
    val name: String,
    val lanUrl: String = "",
    val wanUrl: String = "",
    val encryptedPairingKey: String = "",
    val nodeFingerprint: String? = null,
    val tlsFingerprint: String? = null,
    val addedAt: Long = 0L,
)

class NodeStorage(
    private val context: Context,
    private val vault: SecretVault = AndroidKeystoreVault(),
) {
    private val nodesKey = stringPreferencesKey("paired_nodes_json")
    private val activeNodeIdKey = stringPreferencesKey("active_node_id")

    val nodesFlow: Flow<List<SavedNode>> = context.gsmDataStore.data.map { prefs ->
        val raw = prefs[nodesKey] ?: return@map emptyList()
        val records = runCatching { GsmJson.decodeFromString<List<StoredNodeRecord>>(raw) }
            .getOrDefault(emptyList())
        records.mapNotNull { rec ->
            val plainKey = runCatching { vault.decrypt(rec.encryptedPairingKey) }.getOrNull()
                ?: return@mapNotNull null
            SavedNode(
                id = rec.id,
                name = rec.name,
                lanUrl = rec.lanUrl,
                wanUrl = rec.wanUrl,
                pairingKey = plainKey,
                nodeFingerprint = rec.nodeFingerprint,
                tlsFingerprint = rec.tlsFingerprint,
                addedAt = rec.addedAt,
            )
        }
    }

    val activeNodeIdFlow: Flow<String?> = context.gsmDataStore.data.map { prefs ->
        prefs[activeNodeIdKey]
    }

    suspend fun upsertNode(node: SavedNode) {
        context.gsmDataStore.edit { prefs ->
            val current = prefs[nodesKey]?.let {
                runCatching { GsmJson.decodeFromString<List<StoredNodeRecord>>(it) }.getOrDefault(emptyList())
            }.orEmpty().toMutableList()

            val encryptedKey = vault.encrypt(node.pairingKey)
            val record = StoredNodeRecord(
                id = node.id,
                name = node.name,
                lanUrl = node.lanUrl,
                wanUrl = node.wanUrl,
                encryptedPairingKey = encryptedKey,
                nodeFingerprint = node.nodeFingerprint,
                tlsFingerprint = node.tlsFingerprint,
                addedAt = node.addedAt,
            )

            val idx = current.indexOfFirst { it.id == node.id }
            if (idx >= 0) current[idx] = record else current.add(record)
            prefs[nodesKey] = GsmJson.encodeToString(current)
            if (prefs[activeNodeIdKey].isNullOrBlank()) {
                prefs[activeNodeIdKey] = node.id
            }
        }
    }

    suspend fun deleteNode(nodeId: String) {
        context.gsmDataStore.edit { prefs ->
            val current = prefs[nodesKey]?.let {
                runCatching { GsmJson.decodeFromString<List<StoredNodeRecord>>(it) }.getOrDefault(emptyList())
            }.orEmpty().filterNot { it.id == nodeId }
            prefs[nodesKey] = GsmJson.encodeToString(current)
            if (prefs[activeNodeIdKey] == nodeId) {
                if (current.isNotEmpty()) {
                    prefs[activeNodeIdKey] = current.first().id
                } else {
                    prefs.remove(activeNodeIdKey)
                }
            }
        }
    }

    suspend fun setActiveNode(nodeId: String) {
        context.gsmDataStore.edit { prefs ->
            prefs[activeNodeIdKey] = nodeId
        }
    }
}
