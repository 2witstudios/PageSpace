"use client";

import useSWR from 'swr';
import { Settings2 } from 'lucide-react';
import { Button } from '@/imago/retained/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/imago/retained/components/ui/dropdown-menu';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { contentModeOf, isContentMode, useContentModeConversion } from './useContentModeConversion';

interface PageSetupButtonProps {
  pageId: string;
}

interface PageDetails {
  contentMode?: 'html' | 'markdown';
}

const fetcher = async (url: string): Promise<PageDetails> => {
  const response = await fetchWithAuth(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch page details: ${response.status}`);
  }
  return response.json();
};

export function PageSetupButton({ pageId }: PageSetupButtonProps) {
  const { data: pageData, mutate } = useSWR(
    pageId ? `/api/pages/${pageId}` : null,
    fetcher,
    {
      revalidateOnFocus: false,
      refreshInterval: 300000,
    }
  );
  const { isConverting, convert } = useContentModeConversion(pageId, mutate);

  const contentMode = contentModeOf(pageData);
  const isDisabled = isConverting || !pageData;

  const handleModeChange = (nextMode: string) => {
    if (isContentMode(nextMode)) void convert(nextMode, contentMode);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          disabled={isDisabled}
          aria-label="Page setup"
        >
          <Settings2 className="h-4 w-4 sm:mr-2" />
          <span className="hidden sm:inline">Page Setup</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>Page Format</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={contentMode} onValueChange={handleModeChange}>
          <DropdownMenuRadioItem value="html" disabled={isDisabled}>
            Rich Text
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="markdown" disabled={isDisabled}>
            Markdown
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
