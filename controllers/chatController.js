const Conversation = require('../models/Conversation');
const FAQ = require('../models/FAQ');
const UploadedFile = require('../models/UploadedFile');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const pdf = require('pdf-parse');

// Generate a unique session ID
const generateSessionId = () => {
  return Math.random().toString(36).substring(2) + Date.now().toString(36);
};

// Get or create conversation
exports.getOrCreateConversation = async (req, res) => {
  try {
    let { sessionId } = req.body;
    
    if (!sessionId) {
      sessionId = generateSessionId();
      const newConversation = new Conversation({ sessionId, messages: [] });
      await newConversation.save();
      return res.json({ sessionId, messages: [] });
    }
    
    const conversation = await Conversation.findOne({ sessionId });
    if (!conversation) {
      const newConversation = new Conversation({ sessionId, messages: [] });
      await newConversation.save();
      return res.json({ sessionId, messages: [] });
    }
    
    res.json({ sessionId, messages: conversation.messages });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Extract text from PDF file
const extractTextFromPDF = async (filePath) => {
  try {
    console.log('Extracting text from PDF:', filePath);
    const dataBuffer = fs.readFileSync(filePath);
    const data = await pdf(dataBuffer);
    console.log('PDF text extraction successful, characters:', data.text.length);
    return data.text;
  } catch (error) {
    console.error('Error extracting text from PDF:', error);
    throw new Error('Failed to extract text from PDF');
  }
};

// Extract text from TXT file
const extractTextFromTXT = (filePath) => {
  try {
    console.log('Reading text from TXT file:', filePath);
    const content = fs.readFileSync(filePath, 'utf8');
    console.log('TXT file reading successful, characters:', content.length);
    return content;
  } catch (error) {
    console.error('Error reading text file:', error);
    throw new Error('Failed to read text file');
  }
};

// Upload and process file
exports.uploadFile = async (req, res) => {
  try {
    const { sessionId } = req.body;
    
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    
    if (!sessionId) {
      return res.status(400).json({ error: 'Session ID is required' });
    }
    
    console.log('File upload received:', {
      originalName: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      sessionId: sessionId
    });
    
    let textContent = '';
    const filePath = req.file.path;
    
    try {
      // Extract text based on file type
      if (req.file.mimetype === 'application/pdf') {
        textContent = await extractTextFromPDF(filePath);
      } else if (req.file.mimetype === 'text/plain') {
        textContent = extractTextFromTXT(filePath);
      } else {
        // Delete the file if it's not supported
        fs.unlinkSync(filePath);
        return res.status(400).json({ error: 'Unsupported file type. Please upload PDF or TXT files.' });
      }
      
      console.log('Text content extracted successfully, length:', textContent.length);
      
    } catch (extractionError) {
      // Clean up the uploaded file if extraction fails
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      return res.status(500).json({ error: `Failed to process file: ${extractionError.message}` });
    }
    
    // Save file info to database with extracted text
    const uploadedFile = new UploadedFile({
      filename: req.file.filename,
      originalName: req.file.originalname,
      path: filePath,
      size: req.file.size,
      mimeType: req.file.mimetype,
      textContent: textContent,
      sessionId: sessionId
    });
    
    await uploadedFile.save();
    
    console.log('File saved to database successfully:', uploadedFile._id);
    
    res.json({ 
      success: true, 
      message: 'File uploaded and processed successfully',
      filename: req.file.originalname,
      fileId: uploadedFile._id,
      textLength: textContent.length
    });
    
  } catch (error) {
    console.error('File upload error:', error);
    
    // Clean up uploaded file if it exists
    if (req.file && req.file.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    
    res.status(500).json({ error: 'Failed to upload and process file' });
  }
};

// Get uploaded files for session
exports.getUploadedFiles = async (req, res) => {
  try {
    const { sessionId } = req.params;
    
    const files = await UploadedFile.find({ sessionId }).sort({ uploadedAt: -1 });
    
    res.json(files);
  } catch (error) {
    console.error('Error fetching files:', error);
    res.status(500).json({ error: 'Failed to fetch files' });
  }
};

// Get specific file content
exports.getFileContent = async (req, res) => {
  try {
    const { fileId } = req.params;
    
    const file = await UploadedFile.findById(fileId);
    
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }
    
    res.json({
      filename: file.originalName,
      content: file.textContent,
      uploadedAt: file.uploadedAt
    });
  } catch (error) {
    console.error('Error fetching file content:', error);
    res.status(500).json({ error: 'Failed to fetch file content' });
  }
};

// Send message to AI with file context
exports.sendMessage = async (req, res) => {
  try {
    const { sessionId, message } = req.body;
    
    if (!sessionId || !message) {
      return res.status(400).json({ error: 'Session ID and message are required' });
    }
    
    // Find conversation
    let conversation = await Conversation.findOne({ sessionId });
    if (!conversation) {
      conversation = new Conversation({ sessionId, messages: [] });
    }
    
    // Add user message to conversation
    conversation.messages.push({
      text: message,
      sender: 'user',
      timestamp: new Date()
    });
    
    // First check if we have a matching FAQ
    const faqs = await FAQ.find({});
    let faqMatch = null;
    
    for (const faq of faqs) {
      if (message.toLowerCase().includes(faq.question.toLowerCase())) {
        faqMatch = faq.answer;
        break;
      }
    }
    
    let botResponse;
    let usedFileContext = false;
    
    if (faqMatch) {
      // Use FAQ answer if found
      botResponse = faqMatch;
    } else {
      // Check if we have uploaded files for context
      const uploadedFiles = await UploadedFile.find({ sessionId });
      
      if (uploadedFiles.length > 0) {
        usedFileContext = true;
        let fileContext = 'I have these uploaded files available:\n';
        
        uploadedFiles.forEach((file, index) => {
          fileContext += `File ${index + 1}: ${file.originalName} (${file.mimeType}, ${Math.ceil(file.size / 1024)}KB)\n`;
        });
        
        fileContext += '\nPlease answer questions based on the content of these files when relevant.\n\n';
        
        // Use DEEPSEEK API with file context
        try {
          const response = await axios.post('https://api.deepseek.com/v1/chat/completions', {
            model: 'deepseek-chat',
            messages: [
              {
                role: 'system',
                content: `You are a helpful customer support assistant. ${fileContext}Use the uploaded files content to answer questions when appropriate. If the user asks about file content, provide detailed answers based on the files.`
              },
              {
                role: 'user',
                content: `I have uploaded these files: ${uploadedFiles.map(f => f.originalName).join(', ')}. My question: ${message}`
              }
            ],
            max_tokens: 1000,
            temperature: 0.7,
            stream: false
          }, {
            headers: {
              'Authorization': 'Bearer sk-0ee285909da64a0d94f9c2e5aabd2e63',
              'Content-Type': 'application/json'
            },
            timeout: 20000
          });
          
          botResponse = response.data.choices[0].message.content;
        } catch (error) {
          console.error('DeepSeek API error:', error.response?.data || error.message);
          botResponse = "I'm having trouble processing your request with the uploaded files. Please try again.";
        }
      } else {
        // No files uploaded, use regular response
        try {
          const response = await axios.post('https://api.deepseek.com/v1/chat/completions', {
            model: 'deepseek-chat',
            messages: [
              {
                role: 'system',
                content: 'You are a helpful, friendly customer support assistant. Provide clear and helpful responses.'
              },
              {
                role: 'user',
                content: message
              }
            ],
            max_tokens: 500,
            temperature: 0.7,
            stream: false
          }, {
            headers: {
              'Authorization': 'Bearer sk-0ee285909da64a0d94f9c2e5aabd2e63',
              'Content-Type': 'application/json'
            },
            timeout: 15000
          });
          
          botResponse = response.data.choices[0].message.content;
        } catch (error) {
          console.error('DeepSeek API error:', error.response?.data || error.message);
          botResponse = "I'm having trouble connecting to the support system. Please try again later.";
        }
      }
    }
    
    // Add bot response to conversation
    conversation.messages.push({
      text: botResponse,
      sender: 'bot',
      timestamp: new Date(),
      isFromFAQ: !!faqMatch,
      usedFileContext: usedFileContext
    });
    
    await conversation.save();
    
    res.json({ 
      response: botResponse, 
      sessionId,
      isFromFAQ: !!faqMatch,
      usedFileContext: usedFileContext
    });
  } catch (error) {
    console.error('Server error in sendMessage:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// Test AI connection
exports.testAI = async (req, res) => {
  try {
    const response = await axios.post('https://api.deepseek.com/v1/chat/completions', {
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'Hello, are you working?' }],
      max_tokens: 50
    }, {
      headers: {
        'Authorization': 'Bearer sk-0ee285909da64a0d94f9c2e5aabd2e63',
        'Content-Type': 'application/json'
      }
    });
    
    res.json({ 
      success: true, 
      message: 'DeepSeek API is working correctly',
      response: response.data.choices[0].message.content
    });
  } catch (error) {
    console.error('DeepSeek test error:', error.response?.data || error.message);
    res.status(500).json({ 
      error: 'DeepSeek API test failed',
      details: error.response?.data || error.message 
    });
  }
};

// Test file processing
exports.testFileProcessing = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided for testing' });
    }
    
    let extractedText = '';
    const filePath = req.file.path;
    
    if (req.file.mimetype === 'application/pdf') {
      extractedText = await extractTextFromPDF(filePath);
    } else if (req.file.mimetype === 'text/plain') {
      extractedText = extractTextFromTXT(filePath);
    } else {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Unsupported file type for testing' });
    }
    
    // Clean up test file
    fs.unlinkSync(filePath);
    
    res.json({
      success: true,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      textLength: extractedText.length,
      preview: extractedText.substring(0, 200) + '...'
    });
    
  } catch (error) {
    console.error('File processing test error:', error);
    
    // Clean up file if it exists
    if (req.file && req.file.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    
    res.status(500).json({ error: 'File processing test failed: ' + error.message });
  }
};