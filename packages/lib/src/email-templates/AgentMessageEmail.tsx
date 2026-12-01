import * as React from 'react';
import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Link,
  Section,
  Text,
} from '@react-email/components';
import { emailStyles } from './shared-styles';

interface AgentMessageEmailProps {
  userName: string;
  agentName: string;
  messageTitle: string;
  messagePreview: string;
  viewUrl: string;
  unsubscribeUrl?: string;
}

/** SLP-2: an agent messaged its owner on its own (notify_user). */
export function AgentMessageEmail({
  userName,
  agentName,
  messageTitle,
  messagePreview,
  viewUrl,
  unsubscribeUrl,
}: AgentMessageEmailProps) {
  return (
    <Html>
      <Head />
      <Body style={emailStyles.main}>
        <Container style={emailStyles.container}>
          <Section style={emailStyles.header}>
            <Heading style={emailStyles.headerTitle}>PageSpace</Heading>
          </Section>
          <Section style={emailStyles.content}>
            <Text style={emailStyles.contentHeading}>{messageTitle}</Text>
            <Text style={emailStyles.paragraph}>
              Hi {userName},
            </Text>
            <Text style={emailStyles.paragraph}>
              Your agent <strong>{agentName}</strong> has something for you:
            </Text>
            <Section style={emailStyles.messageBox}>
              <Text style={emailStyles.messageText}>{messagePreview}</Text>
            </Section>
            <Section style={emailStyles.buttonContainer}>
              <Button style={emailStyles.button} href={viewUrl}>
                Open the conversation
              </Button>
            </Section>
          </Section>
          <Section style={emailStyles.footer}>
            <Text style={emailStyles.footerText}>
              You&apos;re receiving this email because one of your PageSpace agents sent you a message. You can turn agent
              messages off, or set quiet hours and a daily limit, in Settings → Notifications.
            </Text>
            {unsubscribeUrl && (
              <Text style={emailStyles.footerText}>
                <Link href={unsubscribeUrl} style={emailStyles.link}>
                  Unsubscribe from agent message emails
                </Link>
              </Text>
            )}
          </Section>
        </Container>
      </Body>
    </Html>
  );
}
