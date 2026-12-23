'use client';

import { TreePage } from '@/hooks/usePageTree';

// Import specialized viewers
import PDFViewer from './viewers/PDFViewer';
import ImageViewer from '@/components/layout/middle-content/page-views/file/viewers/ImageViewer';
import CodeViewer from './viewers/CodeViewer';
import DocxViewer from './viewers/DocxViewer';
import GenericFileViewer from '@/components/layout/middle-content/page-views/file/viewers/GenericFileViewer';
import VideoViewer from '@/components/layout/middle-content/page-views/file/viewers/VideoViewer';

interface FileViewerProps {
  page: TreePage;
}

// Helper function to determine file type from mime type
function getFileType(mimeType: string | undefined, fileName: string | undefined): string {
  if (!mimeType) return 'generic';
  
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType.startsWith('text/') || isCodeFile(fileName)) return 'code';
  if (isWordDocument(mimeType)) return 'docx';
  if (isOfficeDocument(mimeType)) return 'office';
  
  return 'generic';
}

// Check if file is a code file based on extension
function isCodeFile(fileName: string | undefined): boolean {
  if (!fileName) return false;
  const codeExtensions = [
    '.js', '.jsx', '.ts', '.tsx', '.py', '.java', '.c', '.cpp', '.cs',
    '.rb', '.go', '.rs', '.php', '.swift', '.kt', '.scala', '.r',
    '.html', '.css', '.scss', '.sass', '.less', '.json', '.xml', '.yaml', '.yml',
    '.md', '.markdown', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat',
    '.sql', '.graphql', '.gql', '.vue', '.svelte'
  ];
  return codeExtensions.some(ext => fileName.toLowerCase().endsWith(ext));
}

// Check if file is a Word document
function isWordDocument(mimeType: string): boolean {
  const wordTypes = [
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ];
  return wordTypes.includes(mimeType);
}

// Check if file is an office document (excluding Word)
function isOfficeDocument(mimeType: string): boolean {
  const officeTypes = [
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ];
  return officeTypes.includes(mimeType);
}


export default function FileViewer({ page }: FileViewerProps) {
  const fileType = getFileType(page.mimeType, page.originalFileName);

  // Render appropriate viewer based on file type
  const renderViewer = () => {
    switch (fileType) {
      case 'pdf':
        return <PDFViewer page={page} />;
      case 'image':
        return <ImageViewer page={page} />;
      case 'video':
        return <VideoViewer page={page} />;
      case 'code':
        return <CodeViewer page={page} />;
      case 'docx':
        return <DocxViewer page={page} />;
      default:
        return <GenericFileViewer page={page} />;
    }
  };

  return renderViewer();
}