import 'server-only';

import type { Document, Db } from 'mongodb';

import type { ArtifactKind } from '@/components/artifact';
import type { VisibilityType } from '@/components/visibility-selector';
import { ChatSDKError } from '../errors';
import { generateUUID } from '../utils';
import { getPESMongoDb } from '../ingestion/mongodb';
import { generateHashedPassword } from './utils';
import type { Chat, DBMessage, Suggestion, User } from './schema';

type MongoDocument = Document & { _id?: string };
type StoredDocument = {
  id: string;
  createdAt: Date;
  title: string;
  kind: ArtifactKind;
  content: string | null;
  userId: string;
};

let appIndexesReady: Promise<void> | undefined;

async function getAppDb(): Promise<Db> {
  const db = await getPESMongoDb();
  if (!appIndexesReady) {
    appIndexesReady = Promise.all([
      db
        .collection('app_users')
        .createIndex(
          { email: 1 },
          { name: 'app_users_email_unique', unique: true },
        ),
      db
        .collection('app_users')
        .createIndex({ id: 1 }, { name: 'app_users_id_unique', unique: true }),
      db
        .collection('app_chats')
        .createIndex(
          { userId: 1, createdAt: -1 },
          { name: 'app_chats_user_created' },
        ),
      db
        .collection('app_chats')
        .createIndex({ id: 1 }, { name: 'app_chats_id_unique', unique: true }),
      db
        .collection('app_messages')
        .createIndex(
          { chatId: 1, createdAt: 1 },
          { name: 'app_messages_chat_created' },
        ),
      db
        .collection('app_messages')
        .createIndex(
          { id: 1 },
          { name: 'app_messages_id_unique', unique: true },
        ),
      db
        .collection('app_votes')
        .createIndex(
          { chatId: 1, messageId: 1 },
          { name: 'app_votes_chat_message_unique', unique: true },
        ),
      db
        .collection('app_documents')
        .createIndex(
          { id: 1, createdAt: 1 },
          { name: 'app_documents_id_created_unique', unique: true },
        ),
      db
        .collection('app_suggestions')
        .createIndex(
          { documentId: 1, documentCreatedAt: 1 },
          { name: 'app_suggestions_document_created' },
        ),
      db
        .collection('app_suggestions')
        .createIndex(
          { id: 1 },
          { name: 'app_suggestions_id_unique', unique: true },
        ),
      db
        .collection('app_streams')
        .createIndex(
          { chatId: 1, createdAt: 1 },
          { name: 'app_streams_chat_created' },
        ),
      db
        .collection('app_streams')
        .createIndex(
          { id: 1 },
          { name: 'app_streams_id_unique', unique: true },
        ),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        appIndexesReady = undefined;
        throw error;
      });
  }
  await appIndexesReady;
  return db;
}

function collection(db: Db, name: string) {
  return db.collection<MongoDocument>(name);
}

export async function getUser(email: string): Promise<Array<User>> {
  const db = await getAppDb();
  const rows = await collection(db, 'app_users').find({ email }).toArray();
  return rows as unknown as Array<User>;
}

export async function createUser(email: string, password: string) {
  const db = await getAppDb();
  const id = generateUUID();
  const hashedPassword = generateHashedPassword(password);
  return collection(db, 'app_users').insertOne({
    id,
    email,
    password: hashedPassword,
  });
}

export async function createGuestUser() {
  const db = await getAppDb();
  const id = generateUUID();
  const email = `guest-${Date.now()}-${id.slice(0, 8)}`;
  const password = generateHashedPassword(generateUUID());
  await collection(db, 'app_users').insertOne({
    id,
    email,
    password,
  });
  return [{ id, email }];
}

export async function saveChat({
  id,
  userId,
  title,
  visibility,
}: {
  id: string;
  userId: string;
  title: string;
  visibility: VisibilityType;
}) {
  const db = await getAppDb();
  return collection(db, 'app_chats').insertOne({
    id,
    createdAt: new Date(),
    userId,
    title,
    visibility,
  });
}

export async function deleteChatById({ id }: { id: string }) {
  const db = await getAppDb();
  const chats = collection(db, 'app_chats');
  const selected = await chats.findOne({ id });
  if (!selected) return undefined;

  await collection(db, 'app_votes').deleteMany({ chatId: id });
  await collection(db, 'app_messages').deleteMany({ chatId: id });
  await collection(db, 'app_streams').deleteMany({ chatId: id });
  await chats.deleteOne({ id });
  return selected as unknown as Chat;
}

export async function getChatsByUserId({
  id,
  limit,
  startingAfter,
  endingBefore,
}: {
  id: string;
  limit: number;
  startingAfter: string | null;
  endingBefore: string | null;
}) {
  const db = await getAppDb();
  const chats = collection(db, 'app_chats');
  const where: MongoDocument = { userId: id };

  if (startingAfter) {
    const selected = await chats.findOne({ id: startingAfter });
    if (!selected) {
      throw new ChatSDKError(
        'not_found:database',
        `Chat with id ${startingAfter} not found`,
      );
    }
    where.createdAt = { $gt: selected.createdAt };
  } else if (endingBefore) {
    const selected = await chats.findOne({ id: endingBefore });
    if (!selected) {
      throw new ChatSDKError(
        'not_found:database',
        `Chat with id ${endingBefore} not found`,
      );
    }
    where.createdAt = { $lt: selected.createdAt };
  }

  const rows = await chats
    .find(where)
    .sort({ createdAt: -1 })
    .limit(limit + 1)
    .toArray();
  const hasMore = rows.length > limit;
  return {
    chats: (hasMore ? rows.slice(0, limit) : rows) as unknown as Array<Chat>,
    hasMore,
  };
}

export async function getChatById({ id }: { id: string }) {
  const db = await getAppDb();
  const selected = await collection(db, 'app_chats').findOne({ id });
  if (!selected) {
    throw new ChatSDKError('not_found:database', 'Chat not found');
  }
  return selected as unknown as Chat;
}

export async function saveMessages({
  messages,
}: {
  messages: Array<DBMessage>;
}) {
  if (messages.length === 0) return { acknowledged: true, insertedCount: 0 };
  const db = await getAppDb();
  return collection(db, 'app_messages').insertMany(
    messages.map((message) => ({ ...message })),
  );
}

export async function getMessagesByChatId({ id }: { id: string }) {
  const db = await getAppDb();
  const rows = await collection(db, 'app_messages')
    .find({ chatId: id })
    .sort({ createdAt: 1 })
    .toArray();
  return rows as unknown as Array<DBMessage>;
}

export async function voteMessage({
  chatId,
  messageId,
  type,
}: {
  chatId: string;
  messageId: string;
  type: 'up' | 'down';
}) {
  const db = await getAppDb();
  return collection(db, 'app_votes').updateOne(
    { chatId, messageId },
    { $set: { chatId, messageId, isUpvoted: type === 'up' } },
    { upsert: true },
  );
}

export async function getVotesByChatId({ id }: { id: string }) {
  const db = await getAppDb();
  return collection(db, 'app_votes').find({ chatId: id }).toArray();
}

export async function saveDocument({
  id,
  title,
  kind,
  content,
  userId,
}: {
  id: string;
  title: string;
  kind: ArtifactKind;
  content: string;
  userId: string;
}) {
  const db = await getAppDb();
  const record: StoredDocument = {
    id,
    createdAt: new Date(),
    title,
    kind,
    content,
    userId,
  };
  await collection(db, 'app_documents').insertOne(record);
  return [record];
}

export async function getDocumentsById({ id }: { id: string }) {
  const db = await getAppDb();
  const rows = await collection(db, 'app_documents')
    .find({ id })
    .sort({ createdAt: 1 })
    .toArray();
  return rows as unknown as Array<StoredDocument>;
}

export async function getDocumentById({ id }: { id: string }) {
  const db = await getAppDb();
  const selected = await collection(db, 'app_documents')
    .find({ id })
    .sort({ createdAt: -1 })
    .limit(1)
    .next();
  return (selected as unknown as StoredDocument | null) ?? undefined;
}

export async function deleteDocumentsByIdAfterTimestamp({
  id,
  timestamp,
}: {
  id: string;
  timestamp: Date;
}) {
  const db = await getAppDb();
  const documents = collection(db, 'app_documents');
  const selected = await documents
    .find({ id, createdAt: { $gt: timestamp } })
    .toArray();
  if (selected.length === 0) return [];
  await collection(db, 'app_suggestions').deleteMany({
    documentId: id,
    documentCreatedAt: { $gt: timestamp },
  });
  await documents.deleteMany({ id, createdAt: { $gt: timestamp } });
  return selected as unknown as Array<StoredDocument>;
}

export async function saveSuggestions({
  suggestions,
}: {
  suggestions: Array<Suggestion>;
}) {
  if (suggestions.length === 0) {
    return { acknowledged: true, insertedCount: 0 };
  }
  const db = await getAppDb();
  return collection(db, 'app_suggestions').insertMany(
    suggestions.map((suggestion) => ({
      ...suggestion,
    })),
  );
}

export async function getSuggestionsByDocumentId({
  documentId,
}: {
  documentId: string;
}) {
  const db = await getAppDb();
  const rows = await collection(db, 'app_suggestions')
    .find({ documentId })
    .toArray();
  return rows as unknown as Array<Suggestion>;
}

export async function getMessageById({ id }: { id: string }) {
  const db = await getAppDb();
  const rows = await collection(db, 'app_messages').find({ id }).toArray();
  return rows as unknown as Array<DBMessage>;
}

export async function deleteMessagesByChatIdAfterTimestamp({
  messageId,
  userId,
}: {
  messageId: string;
  userId: string;
}) {
  const db = await getAppDb();
  const messages = collection(db, 'app_messages');
  const selected = await messages.findOne({ id: messageId });
  if (!selected) throw new ChatSDKError('forbidden:chat');

  const chat = await collection(db, 'app_chats').findOne({
    id: selected.chatId,
    userId,
  });
  if (!chat) throw new ChatSDKError('forbidden:chat');

  const selectedAt = selected.createdAt as Date;
  const ids = (
    await messages
      .find({ chatId: selected.chatId, createdAt: { $gte: selectedAt } })
      .project<{ id: string }>({ id: 1 })
      .toArray()
  ).map((message) => message.id);

  if (ids.length === 0) return;
  await collection(db, 'app_votes').deleteMany({
    chatId: selected.chatId,
    messageId: { $in: ids },
  });
  return messages.deleteMany({
    chatId: selected.chatId,
    id: { $in: ids },
  });
}

export async function updateChatVisiblityById({
  chatId,
  visibility,
  userId,
}: {
  chatId: string;
  visibility: 'private' | 'public';
  userId: string;
}) {
  const db = await getAppDb();
  const chats = collection(db, 'app_chats');
  const selected = await chats.findOne({ id: chatId, userId });
  if (!selected) throw new ChatSDKError('forbidden:chat');
  await chats.updateOne({ id: chatId, userId }, { $set: { visibility } });
  return { id: chatId };
}

export async function getMessageCountByUserId({
  id,
  differenceInHours,
}: {
  id: string;
  differenceInHours: number;
}) {
  const db = await getAppDb();
  const userChats = await collection(db, 'app_chats')
    .find({ userId: id })
    .project<{ id: string }>({ id: 1 })
    .toArray();
  if (userChats.length === 0) return 0;
  const chatIds = userChats.map((chat) => chat.id);
  const threshold = new Date(Date.now() - differenceInHours * 60 * 60 * 1000);
  return collection(db, 'app_messages').countDocuments({
    chatId: { $in: chatIds },
    createdAt: { $gte: threshold },
    role: 'user',
  });
}

export async function createStreamId({
  streamId,
  chatId,
}: {
  streamId: string;
  chatId: string;
}) {
  const db = await getAppDb();
  await collection(db, 'app_streams').insertOne({
    id: streamId,
    chatId,
    createdAt: new Date(),
  });
}

export async function getStreamIdsByChatId({ chatId }: { chatId: string }) {
  const db = await getAppDb();
  const rows = await collection(db, 'app_streams')
    .find({ chatId })
    .sort({ createdAt: 1 })
    .project<{ id: string }>({ id: 1 })
    .toArray();
  return rows.map(({ id }) => id);
}
