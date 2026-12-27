/**
 * Configure OpenAuth to use [DynamoDB](https://aws.amazon.com/dynamodb/) as a storage adapter.
 *
 * ```ts
 * import { DynamoStorage } from "@openauthjs/openauth/storage/dynamo"
 *
 * const storage = DynamoStorage({
 *   table: "my-table",
 *   pk: "pk",
 *   sk: "sk"
 * })
 *
 * export default issuer({
 *   storage,
 *   // ...
 * })
 * ```
 *
 * @packageDocumentation
 */

import { client } from "./aws.js"
import { joinKey, splitKey, StorageAdapter } from "./storage.js"

/**
 * Configure the DynamoDB table that's created.
 *
 * @example
 * ```ts
 * {
 *   table: "my-table",
 *   pk: "pk",
 *   sk: "sk"
 * }
 * ```
 */
export interface DynamoStorageOptions {
  /**
   * The name of the DynamoDB table.
   */
  table: string
  /**
   * The primary key column name.
   * @default "pk"
   */
  pk?: string
  /**
   * The sort key column name.
   * @default "sk"
   */
  sk?: string
  /**
   * Endpoint URL for the DynamoDB service. Useful for local testing.
   * @default "https://dynamodb.{region}.amazonaws.com"
   */
  endpoint?: string
  /**
   * The name of the time to live attribute.
   * @default "expiry"
   */
  ttl?: string
}

/**
 * Creates a DynamoDB store.
 * @param options - The config for the adapter.
 */
export function DynamoStorage(options: DynamoStorageOptions): StorageAdapter {
  const pk = options.pk || "pk"
  const sk = options.sk || "sk"
  const ttl = options.ttl || "expiry"
  const tableName = options.table

  function parseKey(key: string[]) {
    if (key.length === 2) {
      return {
        pk: key[0],
        sk: key[1],
      }
    }
    return {
      pk: joinKey(key.slice(0, 2)),
      sk: joinKey(key.slice(2)),
    }
  }

  async function dynamo(action: string, payload: any) {
    const c = await client()
    const endpoint =
      options.endpoint || `https://dynamodb.${c.region}.amazonaws.com`
    const response = await c.fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-amz-json-1.0",
        "X-Amz-Target": `DynamoDB_20120810.${action}`,
      },
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      // A condition that isn't met is an expected outcome of the counters
      const error = (await response.json().catch(() => undefined)) as
        | { __type?: string }
        | undefined
      if (error?.__type?.endsWith("#ConditionalCheckFailedException"))
        return null
      throw new Error(`DynamoDB request failed: ${response.statusText}`)
    }

    return response.json() as Promise<any>
  }

  return {
    async get(key: string[]) {
      const { pk: keyPk, sk: keySk } = parseKey(key)
      const params = {
        TableName: tableName,
        // Every read is strongly consistent: a code has to be readable right after it was sent
        ConsistentRead: true,
        Key: {
          [pk]: { S: keyPk },
          [sk]: { S: keySk },
        },
      }
      const result = await dynamo("GetItem", params)
      if (!result.Item) return
      if (result.Item[ttl] && result.Item[ttl].N < Date.now() / 1000) {
        return
      }
      return JSON.parse(result.Item.value.S)
    },

    async set(key: string[], value: any, expiry?: Date) {
      const parsed = parseKey(key)
      const params = {
        TableName: tableName,
        Item: {
          [pk]: { S: parsed.pk },
          [sk]: { S: parsed.sk },
          ...(expiry
            ? {
                [ttl]: { N: Math.floor(expiry.getTime() / 1000).toString() },
              }
            : {}),
          value: { S: JSON.stringify(value) },
        },
      }
      await dynamo("PutItem", params)
    },

    async remove(key: string[]) {
      const { pk: keyPk, sk: keySk } = parseKey(key)
      const params = {
        TableName: tableName,
        Key: {
          [pk]: { S: keyPk },
          [sk]: { S: keySk },
        },
        ReturnValues: "ALL_OLD",
      }

      const result = await dynamo("DeleteItem", params)
      return !!result.Attributes
    },

    async incr(key: string[], max: number) {
      const parsed = parseKey(key)
      const result = await dynamo("UpdateItem", {
        TableName: tableName,
        Key: {
          [pk]: { S: parsed.pk },
          [sk]: { S: parsed.sk },
        },
        UpdateExpression: "ADD #n :one",
        ConditionExpression:
          "attribute_exists(#pk) AND (attribute_not_exists(#n) OR #n < :max)",
        ExpressionAttributeNames: { "#n": "n", "#pk": pk },
        ExpressionAttributeValues: {
          ":one": { N: "1" },
          ":max": { N: String(max) },
        },
        ReturnValues: "UPDATED_NEW",
      })
      return result ? Number(result.Attributes.n.N) : undefined
    },

    async count(
      key: string[],
      max: number,
      expiry: Date,
      step = 1,
      id: string = crypto.randomUUID(),
    ) {
      const parsed = parseKey(key)
      if (step === 0) {
        const result = await dynamo("GetItem", {
          TableName: tableName,
          ConsistentRead: true,
          Key: {
            [pk]: { S: parsed.pk },
            [sk]: { S: parsed.sk },
          },
          ProjectionExpression: "#n",
          ExpressionAttributeNames: { "#n": "n" },
        })
        if (!result.Item?.n?.N) return 0
        const n = Number(result.Item.n.N)
        return n >= max ? undefined : n
      }
      const result = await dynamo("UpdateItem", {
        TableName: tableName,
        Key: {
          [pk]: { S: parsed.pk },
          [sk]: { S: parsed.sk },
        },
        UpdateExpression:
          "ADD #n :step SET #ttl = if_not_exists(#ttl, :expiry), #last = :id",
        ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
        ExpressionAttributeNames: {
          "#n": "n",
          "#ttl": ttl,
          "#last": "last",
        },
        ExpressionAttributeValues: {
          ":id": { S: id },
          ":step": { N: String(step) },
          ":max": { N: String(max) },
          ":expiry": { N: Math.floor(expiry.getTime() / 1000).toString() },
        },
        ReturnValues: "ALL_NEW",
      })
      return result ? Number(result.Attributes?.n?.N ?? 0) : undefined
    },

    async uncount(key: string[], id: string) {
      const parsed = parseKey(key)
      await dynamo("UpdateItem", {
        TableName: tableName,
        Key: {
          [pk]: { S: parsed.pk },
          [sk]: { S: parsed.sk },
        },
        UpdateExpression: "ADD #n :less REMOVE #last",
        ConditionExpression: "#last = :id",
        ExpressionAttributeNames: { "#n": "n", "#last": "last" },
        ExpressionAttributeValues: { ":id": { S: id }, ":less": { N: "-1" } },
      })
    },

    async *scan(prefix: string[]) {
      const prefixPk =
        prefix.length >= 2 ? joinKey(prefix.slice(0, 2)) : prefix[0]
      const prefixSk = prefix.length > 2 ? joinKey(prefix.slice(2)) : ""
      let lastEvaluatedKey = undefined
      const now = Date.now() / 1000
      while (true) {
        const params = {
          TableName: tableName,
          ExclusiveStartKey: lastEvaluatedKey,
          ConsistentRead: true,
          KeyConditionExpression: prefixSk
            ? `#pk = :pk AND begins_with(#sk, :sk)`
            : `#pk = :pk`,
          ExpressionAttributeNames: {
            "#pk": pk,
            ...(prefixSk && { "#sk": sk }),
          },
          ExpressionAttributeValues: {
            ":pk": { S: prefixPk },
            ...(prefixSk && { ":sk": { S: prefixSk } }),
          },
        }

        const result = await dynamo("Query", params)

        for (const item of result.Items || []) {
          if (item[ttl] && item[ttl].N < now) {
            continue
          }
          yield [
            [...splitKey(item[pk].S), ...splitKey(item[sk].S)],
            JSON.parse(item.value.S),
          ]
        }

        if (!result.LastEvaluatedKey) break
        lastEvaluatedKey = result.LastEvaluatedKey
      }
    },
  }
}
