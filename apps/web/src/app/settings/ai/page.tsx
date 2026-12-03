'use client';

import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ProviderModelSelector } from '@/components/ai/chat/input/ProviderModelSelector';
import { ImageGenerationCard } from './ImageGenerationCard';
import { ModelKeyCard } from './ModelKeyCard';

export default function AiSettingsPage() {
  return (
    <div className="container mx-auto space-y-8 px-4 py-10 sm:px-10">
      <div>
        <Button variant="ghost" size="sm" asChild className="mb-4">
          <Link href="/settings"><ArrowLeft className="mr-2 size-4" />Back to Settings</Link>
        </Button>
        <h1 className="text-3xl font-bold">Model defaults</h1>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Chat model</CardTitle>
          <CardDescription>Used for new chats that follow your account default.</CardDescription>
        </CardHeader>
        <CardContent>
          <ProviderModelSelector variant="outline" />
        </CardContent>
      </Card>
      <ImageGenerationCard />
      <ModelKeyCard />
    </div>
  );
}
