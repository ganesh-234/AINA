require("dotenv").config(); // Optional safeguard

const Conversation = require("../models/Conversation");
const mongoose = require("mongoose");
const { generateResponse, getProviderStatus } = require("../services/llmService");

const createConversation = async (req, res) => {
  try {
    const { userId: bodyUserId } = req.body;

    // 1) Determine userId from auth middleware or request body
    const userId = req.user?.id || bodyUserId;
    if (!userId) {
      return res
        .status(401)
        .json({ error: "Unauthorized: No userId provided" });
    }

    // 2) Create a new conversation document
    const newConversation = new Conversation({
      userId,
      title: "Untitled Conversation",
      messages: [],
    });

    // 3) Save it to the database
    await newConversation.save();

    // 4) Return the new conversation
    res.status(201).json({ conversation: newConversation });
  } catch (error) {
    console.error("createConversation error:", error);
    res.status(500).json({ error: "Failed to create conversation" });
  }
};

// Reply length for the chat assistant. A generous cap lets the model answer at
// a natural, dynamic length (short for short questions, longer when needed) and
// stop on its own, the way Claude or ChatGPT do, instead of being cut off at a
// small fixed limit. Tunable via CHAT_REPLY_MAX_TOKENS.
const CHAT_REPLY_MAX_TOKENS = parseInt(process.env.CHAT_REPLY_MAX_TOKENS || "4096", 10);

async function genmerateTherapyResponse(historyMessages, userMessage) {
  return await generateResponse(historyMessages, userMessage, {
    maxTokens: CHAT_REPLY_MAX_TOKENS,
    preserveNewlines: true,
  });
}

const sendMessage = async (req, res) => {
  try {
    const { conversationId, message, userId: bodyUserId } = req.body;

    // 1) Determine userId (from auth middleware or body)
    const userId = req.user?.id || bodyUserId;
    if (!userId) {
      return res.status(401).json({ error: "No userId provided" });
    }

    // 2) Validate required fields
    if (!conversationId || !message) {
      return res
        .status(400)
        .json({ error: "Missing conversationId or message" });
    }

    // 3) Load the conversation (scoped to this user)
    const conversation = await Conversation.findOne({
      _id: conversationId,
      userId,
    });
    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }

    // 4) Generate AI response
      const activeProviders = getProviderStatus().filter((provider) => provider.configured).map((provider) => provider.key);
      console.log(`[chatControllers] active provider pool=${activeProviders.join(",") || "none"}`);

      const aiText = await genmerateTherapyResponse(
        conversation.messages,
        message
      );

    // 5) Append both user and assistant messages to history and save
    conversation.messages.push(
      { role: "user", content: message },
      { role: "assistant", content: aiText }
    );
    await conversation.save();

    // 6) Return the assistant’s reply
    res.json({ response: aiText });
  } catch (error) {
    console.error("sendMessage error:", error);
    res.status(500).json({ error: error.message });
  }
};
const getConversation = async (req, res) => {
  try {
    const userId = mongoose.Types.ObjectId.createFromHexString(req.params.id);
    const conversation = await Conversation.find({ userId }).sort({
      createdAt: -1,
    });
    res.status(200).json({
      message: "Conversation fetched",
      conversation,
    });
  } catch (error) {
    console.error("getConversation error:", error);
    res.status(500).json({
      message: "Server error",
    });
  }
};
const getSingleConversation = async (req, res) => {
  try {
    const conversationId = req.params.id;
    const singleconversation = await Conversation.findOne({
      _id: conversationId,
      userId: req.user.id,
    });
    if (!singleconversation) {
      return res.status(404).json({ message: "Chat does not exist or you do not have access to it." });
    }
    res.status(200).json({
      message: "Conversation fetched sucessfully",
      singleconversation,
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};
const editChatTitle = async (req, res) => {
  try {
    const conversationId = req.params.id;
    const editedTitle = req.body.title;

    if (!editedTitle || !editedTitle.trim()) {
      return res.status(400).json({ message: "Title is Required" });
    }
    const conversation = await Conversation.findOne({
      _id: conversationId,
      userId: req.user.id,
    });
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found" });
    }
    //update the title
    conversation.title = editedTitle;
    await conversation.save();

    res
      .status(200)
      .json({ message: "Title updated sucessfully", conversation });
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "Server Error" });
  }
};
const deleteSingleConversation = async (req, res) => {
  try {
    const conversationId = req.params.id;
    const conversation = await Conversation.findOne({
      _id: conversationId,
      userId: req.user.id,
    });
    if (!conversation) {
      return res.status(400).json({ message: "Chat not found" });
    }
    const deleteChat = await Conversation.findByIdAndDelete(conversationId);
    if (!deleteChat) {
      return res.status(400).json({ message: "Chat not found" });
    }
    res.status(200).json({ message: "Chat Deleted Sucessfully" });
  } catch (error) {
    return res.status(500).json({ message: "Server Error" });
  }
};

module.exports = {
  createConversation,
  sendMessage,
  getConversation,
  getSingleConversation,
  editChatTitle,
  deleteSingleConversation,
};
